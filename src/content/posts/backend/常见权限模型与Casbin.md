---
title: 常见权限模型与 Casbin
published: 2026-12-08
section: blog
description: 厘清认证与授权边界，沿多租户协作文档工作台演进梳理 ACL、RBAC0–RBAC3、Domains、ABAC、PBAC 与 IAM 的选型定位，并拆解 Python 下 Casbin 的 PERM 求值、自定义 Matcher、Effect 仲裁、SQLAlchemy + FastAPI 落地与五大核心原则。
tags: [权限控制, Casbin, RBAC, ABAC, Python, FastAPI]
category: 后端架构
draft: false
lang: zh-CN
---

写后台接口时，权限判断最早往往只是几行 `if user.is_admin:`。人少、接口少的时候这么写足够直接；但只要业务进入多团队协作、多租户隔离，或者出现「只有作者能删自己草稿」这类条件，硬编码的 `if/else` 就会散落进每个路由和 Service 函数里，改一条规则得翻半个仓库。

动手引入权限框架之前，先把两个容易混在一起的概念划清：**身份认证（Authentication）** 和 **权限控制（Authorization）**。把一个多租户系统想成一座有多家公司入驻的办公大厦：

- **身份认证（JWT / Session / OAuth）** 是大堂保安，负责核对证件，确认「你是张三」；
- **权限控制（如 Casbin）** 是楼内门禁，保安确认完身份后，当你试图进入租户 A 的某间办公室时，门禁对照规则检查「张三在租户 A 的地盘上能不能推开这扇门」。

因为职责不同，用户表、角色表和业务资源表依然应该由项目自己建表维护，权限引擎只负责集中管理规则并给出放行或拒绝的决策。下面以一个**多租户协作文档工作台**为主线，先理清常见权限模型和主流方案的定位边界，再看 Python 下 Casbin（`pycasbin`）怎么把整套鉴权落进工程。

## 常见权限模型演进与选型边界

假设我们在维护一个协作文档工作台：用户在不同工作区（`workspace`）里查看、编辑或删除文档（`doc`），对外提供 `/workspaces/{ws}/docs/{id}` 这类 RESTful 接口。随着协作变复杂，权限模型通常会按下面几步升级：

![多租户文档工作台的权限模型四步演进对比](./images/casbin/permission-models-evolution.svg)

### 1. ACL：主体直连资源，直观但很快失控

访问控制列表（ACL，Access Control List）直接记录「谁对哪个资源有什么操作权」：

- `alice` → `doc-1`: `read`, `write`
- `bob` → `doc-1`: `read`

它最直观，适合少数固定资源开关或单机文件权限。但在协作工作台里，只要用户和文档一多，维护 $M \times N$ 条直连记录很快就会失控——新入职一位编辑，不可能把几百篇旧文档的记录逐条补写一遍。

### 2. RBAC 与 RBAC0–RBAC3 分类：先把「人」和「权限」拆开

基于角色的访问控制（RBAC，Role-Based Access Control）在用户和权限之间插了一层**角色（Role）**：用户绑定角色，角色绑定权限，人员变动时只需调整角色分配。按能力深浅，RBAC 通常分为四个层次：

- **RBAC0（基础模型）**：用户与角色可以是多对多关系，一个用户拥有的权限等于他所有角色权限的并集。例如把读、写、删分别打包成 `viewer`、`editor`、`admin`。
- **RBAC1（角色分层模型）**：在 RBAC0 之上引入角色继承，高阶角色自动继承低阶角色的全部权限（`admin` 继承 `editor`，`editor` 继承 `viewer`）。这避免了每加一个新接口都要给高权限角色重复抄写低权限规则，也防止配置失误导致低级角色反超高级角色。
- **RBAC2（角色约束模型）**：在 RBAC0 之上增加合规与安全约束，包含四类典型限制：
  - **角色互斥（静态职责分离）**：同一用户不能同时拥有互斥角色，例如财务系统里不能既当会计又当审核员；
  - **基数约束**：限制某个角色最多能分配给多少人，例如超级管理员或审批负责人设有上限；
  - **先决条件**：必须先获得低一级角色，才允许授予高一级角色；
  - **运行时互斥（动态职责分离）**：允许用户同时持有两个角色，但在同一次登录会话里只能激活其中一个（例如同时身兼“家长”与“教师”身份时需切换视角）。
- **RBAC3（统一模型）**：合并 RBAC1 的层级继承和 RBAC2 的约束规则，既能分级复用，又能做合规校验。

实际后台设计里还经常出现**用户组、角色组、权限组**三个延展概念：用户组方便按部门或项目批量授角，角色组归类同类职能角色，权限组则按功能模块打包接口与菜单权限，本质都是为了降低批量维护成本。

### 3. RBAC with Domains：多租户域隔离

RBAC 落到多租户工作台时会立刻遇到一个问题：**同一个人，在不同工作区里的身份并不相同。** `alice` 是 `ws-alpha` 的 `admin`，在合作伙伴邀请她加入的 `ws-beta` 里可能只是 `viewer`。如果角色全局唯一，就只能硬拼出 `ws_alpha_admin` 这种带前缀的角色名，很快再次膨胀。

带域的 RBAC（RBAC with Domains）把租户或工作区作为一等维度放进授权关系里：

- `(alice, ws-alpha)` → `admin`
- `(alice, ws-beta)` → `viewer`

角色定义保持干净，不同工作区的权限天然互不串台，再结合 RESTful 路径匹配，就能覆盖多租户 SaaS 里绝大多数接口级鉴权。

### 4. ABAC、PBAC 与 IAM：动态条件与治理全局

当工作台提出更细粒度的业务规则——**所有 `editor` 都能改文档，但只有作者本人可以删除仍处于 `draft`（草稿）状态的文档；一旦发布，必须 `admin` 才能删**——静态角色就表达不了了。

这类判断依赖主体（`sub == doc.owner`）、资源（`doc.status == "draft"`）甚至环境（时间段、来源 IP）的实时属性，属于**基于属性的访问控制（ABAC，Attribute-Based Access Control）**。工程里很少全盘纯写 ABAC（策略散且难审计），更常见的做法是 **RBAC + Domains 定骨架，ABAC 补实例归属和上下文条件**。

另外有两个容易和 RBAC / ABAC 混用的词：

- **PBAC（基于策略的访问控制）**：强调把多维度条件（角色、属性、时间、风控策略）统一收口成集中管理的策略语言与规则引擎，常作为 ABAC 在企业治理层面的工程形态出现。
- **IAM（身份和访问管理）**：不是单一权限模型，而是覆盖账号生命周期、身份认证、权限授权与审计日志的整套安全治理体系，RBAC 往往只是 IAM 里的授权模块之一。

### 模型选型对比

| 模型 / 体系 | 授权骨架 | 优点 | 常见短板 | 适合场景 |
|---|---|---|---|---|
| **ACL** | 主体 → 资源 + 动作 | 概念极简、直觉清晰 | 用户和资源增多后按 $M \times N$ 膨胀 | 极简白名单、少数固定资源开关 |
| **RBAC（0–3）** | 主体 → 角色 → 权限 | 岗位授权收敛，支持继承与职责分离 | 无法隔离同一用户在多租户下的身份 | 单租户企业后台、固定岗位体系 |
| **RBAC + Domains** | (主体, 域) → 角色 → 权限 | 租户隔离彻底，兼顾角色复用 | 难直接表达资源实例归属与动态状态 | 多租户 SaaS、团队工作区 API |
| **ABAC** | 属性表达式动态求值 | 粒度极细，支持上下文与所有权判断 | 策略分散，全盘使用不利于权限审计 | 作者校验、状态机限制、风控规则 |
| **PBAC** | 集中策略语言编排条件 | 规则统一表达，易于跨业务扩展 | 策略编写与排错门槛较高 | 复杂合规策略、中大型企业权限中心 |
| **IAM** | 认证 + 授权 + 审计一体 | 覆盖完整身份治理与单点登录 | 体系重，部署与维护成本高 | 大型组织统一身份与多应用接入 |

:::note[复杂共享图谱场景的边界]
如果业务核心是「文件夹多层嵌套分享、协作者权限传递继承、百万级节点秒级判断可达性」（类似 Google Drive 或 Notion 的图谱共享），那就进入 **ReBAC（基于关系的访问控制，如 Google Zanzibar / SpiceDB）** 的领地，这类场景更依赖图关系索引而非通用规则引擎。
:::

## 方案定位：Casbin 与常见认证/授权平台怎么选

选型时另一个常见误区，是把 **Casbin** 和 **Keycloak / Authing / Ory** 放在同一层级直接比功能多少。它们其实分属两类定位：Casbin 是嵌入业务进程里的**轻量授权库**，而后三者偏向独立部署或托管的**完整身份与权限平台**。

| 方案 | 核心定位 | 涵盖能力 | 优势 | 取舍点 |
|---|---|---|---|---|
| **Casbin** | 嵌入式授权库（支持 Go/Python/Java 等多语言） | 专注授权决策（ACL / RBAC / Domains / ABAC） | 零独立服务依赖、接入成本低、模型高度可定制 | 不管登录认证与管理后台，需自建用户/角色表 |
| **Keycloak** | 开源一体化 IAM 平台 | 认证（OAuth2 / OIDC / SSO）+ RBAC + 管理界面 | 企业级功能齐全、生态成熟、自带完整控制台 | 独立服务部署运维较重，小项目容易过度设计 |
| **Authing** | 托管式身份云（IDaaS） | 认证协议 + 内置 RBAC / ABAC + 图形控制台 + 多语言 SDK | 省去自研登录与运维，接入快 | 依赖外部托管服务，细粒度业务定制受平台边界限制 |
| **Ory（Kratos + Keto）** | 模块化开源安全套件 | Kratos 负责认证、Keto 负责授权（支持 ReBAC） | 认证与授权解耦彻底、云原生与高扩展性好 | 初期架构学习与集成配置曲线较陡 |

一句话收口：**如果项目已经有现成的登录态（JWT / Session）和用户体系，只是想把散落的权限 `if/else` 抽干净，直接用 Casbin 最轻快**；如果从零搭建多应用单点登录、外部身份源联合认证和可视化身份治理，再考虑 Keycloak、Authing 或 Ory。

## Casbin 核心：看懂 PERM 元模型怎么求值

Casbin 的核心设计是 **PERM（Policy, Effect, Request, Matcher）** 元模型：你用一份 `.conf` 文件声明「模型怎么算」，把具体规则存在 `.csv` 或数据库表里，执行器 `Enforcer` 负责在请求到来时按约定求值。

![Casbin PERM 元模型单次鉴权求值流程](./images/casbin/casbin-perm-flow.svg)

一份 `.conf` 由五个固定区块组成（区块里的默认前缀 `r`、`p`、`g`、`e`、`m` 保持约定不要随意改名）：

- `[request_definition]`（`r`）：每次调用 `enforce(...)` 传入的参数结构，例如 `(sub, dom, obj, act)`。
- `[policy_definition]`（`p`）：每条策略规则的列结构，和请求字段对应，按需追加 `eft` 或 `priority`。
- `[role_definition]`（`g`）：角色或分组继承关系；`g = _, _` 表示全局角色，`g = _, _, _` 表示带租户域的角色。
- `[policy_effect]`（`e`）：当多条规则同时命中时，如何汇总成最终的允许或拒绝。
- `[matchers]`（`m`）：每条规则满足什么布尔条件才算命中。

把前面工作台的 **RBAC 继承 + 多租户 Domains + RESTful 路径匹配** 落成配置，只需要这几行：

```ini title="domains_restful.conf"
[request_definition]
r = sub, dom, obj, act

[policy_definition]
p = sub, dom, obj, act

[role_definition]
g = _, _, _

[policy_effect]
e = some(where (p.eft == allow))

[matchers]
m = g(r.sub, p.sub, r.dom) && r.dom == p.dom && keyMatch2(r.obj, p.obj) && regexMatch(r.act, p.act)
```

配套策略与 Python 调用：

```csv title="domains_restful.csv"
p, viewer, ws-alpha, /workspaces/:ws/docs, GET
p, viewer, ws-alpha, /workspaces/:ws/docs/:id, GET
p, editor, ws-alpha, /workspaces/:ws/docs, POST
p, editor, ws-alpha, /workspaces/:ws/docs/:id, ^(PUT|PATCH)$
p, admin,  ws-alpha, /workspaces/:ws/docs/:id, DELETE

p, viewer, ws-beta, /workspaces/:ws/docs/:id, GET

g, editor, viewer, ws-alpha
g, admin, editor, ws-alpha
g, alice, admin, ws-alpha
g, alice, viewer, ws-beta
```

```python
import casbin

e = casbin.Enforcer("domains_restful.conf", "domains_restful.csv")

e.enforce("alice", "ws-alpha", "/workspaces/ws-alpha/docs/42", "DELETE")  # True
e.enforce("alice", "ws-alpha", "/workspaces/ws-alpha/docs/42", "PATCH")   # True
e.enforce("alice", "ws-beta",  "/workspaces/ws-beta/docs/7",   "GET")     # True
e.enforce("alice", "ws-beta",  "/workspaces/ws-beta/docs/7",   "DELETE")  # False
```

有两个常见细节值得留意：
1. `keyMatch2` 里的 `:id` 只匹配单个路径段，`/workspaces/:ws/docs/:id` 不会匹配集合路由 `/workspaces/ws-beta/docs`，列表和详情路由要分别配置；
2. 如果动作列想用通配符（比如允许所有 HTTP 方法），不能指望 `r.act == p.act` 自动把 `*` 当通配符——`==` 只做纯字符串比较，需要改成 `regexMatch(r.act, p.act)`（策略里写 `.*`）或显式判断 `p.act == "*"`。

## 深入 Matcher 与 Effect：自定义判断、拒绝优先与优先级

光靠路径和角色还覆盖不了全部业务规则，Casbin 最核心的两处扩展开关就在 `[matchers]` 和 `[policy_effect]`。

### 1. Matcher 自定义函数：把 ABAC 属性接到 Python

回到工作台里的细粒度需求：`editor` 只能删自己创建的草稿文档，`admin` 则可以删任意文档。

`pycasbin` 允许把 Python 对象（`dataclass`、`SimpleNamespace` 或 ORM 实例）直接传进 `enforce()` 参数位。简单条件可以在 Matcher 里直接写 `r.obj.owner == r.sub`；涉及组合逻辑时，用 `e.add_function(...)` 注册纯 Python 函数，比在 `.conf` 字符串里硬塞长表达式更容易单测和维护：

```ini title="abac_model.conf"
[request_definition]
r = sub, dom, obj, act

[policy_definition]
p = sub, dom, obj_type, act, rule

[role_definition]
g = _, _, _

[policy_effect]
e = some(where (p.eft == allow))

[matchers]
m = g(r.sub, p.sub, r.dom) && r.dom == p.dom && r.act == p.act && (p.rule == "any" || is_draft_owner(r.sub, r.obj))
```

```csv title="abac_policy.csv"
p, viewer, ws-alpha, doc, read, any
p, editor, ws-alpha, doc, delete, owner_draft
p, admin,  ws-alpha, doc, delete, any

g, alice, admin, ws-alpha
g, bob, editor, ws-alpha
g, carol, editor, ws-alpha
```

```python
from dataclasses import dataclass
import casbin

@dataclass
class DocResource:
    doc_id: str
    workspace: str
    owner: str
    status: str

def is_draft_owner(sub: str, obj: DocResource) -> bool:
    return obj.owner == sub and obj.status == "draft"

e = casbin.Enforcer("abac_model.conf", "abac_policy.csv")
e.add_function("is_draft_owner", is_draft_owner)

bob_draft = DocResource("d1", "ws-alpha", owner="bob", status="draft")
bob_pub = DocResource("d2", "ws-alpha", owner="bob", status="published")

e.enforce("bob",   "ws-alpha", bob_draft, "delete")  # True：本人草稿
e.enforce("bob",   "ws-alpha", bob_pub,   "delete")  # False：已发布不可自删
e.enforce("carol", "ws-alpha", bob_draft, "delete")  # False：非作者本人
e.enforce("alice", "ws-alpha", bob_pub,   "delete")  # True：admin 命中 rule == "any"
```

### 2. Effect 与规则优先级：allow、deny 还是数字拍板

给规则加黑名单时，最常见的踩坑就是写了 `deny` 规则却发现依然放行——因为 `[policy_effect]` 还停在默认的 `some(where (p.eft == allow))`。

常用的三种仲裁策略对比如下：

| `policy_effect` 写法 | 需要追加的 `p` 字段 | 仲裁逻辑 | 典型用途 |
|---|---|---|---|
| `e = some(where (p.eft == allow))` | 可省略 `eft`（默认全 `allow`） | **任一允许即放行**，忽略所有 `deny` | 纯白名单体系 |
| `e = some(where (p.eft == allow)) && !some(where (p.eft == deny))` | 需显式加 `eft` | **拒绝优先（deny-override）**，命中任意 `deny` 即否决 | 角色批量授权 + 个别黑名单封禁 |
| `e = priority(p.eft) \|\| deny` | 需加 `priority` 与 `eft` | 按整数 `priority` 排序，**数字越小越优先**，首条命中即拍板 | 分层覆盖（高优特例放行覆盖角色拒绝） |

先看 **拒绝优先（deny-override）**：放开 `editor` 删除文档，但单独封禁 `bob` 删除 `secret-1`：

```ini title="deny_override.conf（关键片段）"
[policy_definition]
p = sub, dom, obj, act, eft

[policy_effect]
e = some(where (p.eft == allow)) && !some(where (p.eft == deny))
```

```csv title="deny_override.csv"
p, editor, ws-alpha, /workspaces/:ws/docs/:id, DELETE, allow
p, bob,    ws-alpha, /workspaces/ws-alpha/docs/secret-1, DELETE, deny
g, bob, editor, ws-alpha
```

尽管 `bob` 继承了 `editor` 的 `allow`，针对 `secret-1` 同时命中了 `deny`，最终仍会被否决为 `False`。

如果反过来需要「高优先级特例放行，覆盖整组角色的拒绝」——例如禁止所有 `editor` 删除机密文档，但特批 `alice` 可以删——就需要用 `priority(p.eft) || deny`：

```ini title="priority.conf（关键片段）"
[policy_definition]
p = priority, sub, dom, obj, act, eft

[policy_effect]
e = priority(p.eft) || deny
```

```csv title="priority.csv"
p, 20, editor, ws-alpha, /workspaces/:ws/docs/:id, DELETE, allow
p, 10, editor, ws-alpha, /workspaces/ws-alpha/docs/secret-1, DELETE, deny
p, 1,  alice,  ws-alpha, /workspaces/ws-alpha/docs/secret-1, DELETE, allow

g, alice, editor, ws-alpha
g, bob, editor, ws-alpha
```

在 `pycasbin` 内部，`[policy_definition]` 中的 `priority` 会被识别为 `p_priority`，加载策略时按整数升序重排（无论文件行序如何，**`1` 永远排在 `10` 和 `20` 之前**）。求值时命中第一条规则即按它的 `eft` 直接拍板，所以 `alice` 命中优先级 `1` 的 `allow` 返回 `True`，`bob` 最高命中优先级 `10` 的 `deny` 返回 `False`。

## Python 工程落地与五大使用原则

把权限系统放进真实后端服务时，最关键的是守住「先认证、再授权」的边界，并把策略规则从本地 CSV 迁移到数据库持久化。

![多租户 Domains 隔离与「认证 → Casbin 授权」落地架构](./images/casbin/workspace-rbac-fastapi.svg)

### 1. 用 `casbin-sqlalchemy-adapter` 持久化与查询规则

安装核心库和 SQLAlchemy 适配器：

```bash
pip install casbin casbin-sqlalchemy-adapter sqlalchemy
```

`casbin_sqlalchemy_adapter.Adapter` 会自动建一张通用的 `casbin_rule` 表，包含 `id`、`ptype`（存 `p` 或 `g`）和 `v0`–`v5` 六个字符串列，用来按顺序存放模型中定义的策略字段。初始化、动态写库以及常用查询 API 如下：

```python
import casbin
from casbin_sqlalchemy_adapter import Adapter
from sqlalchemy import create_engine

engine = create_engine("sqlite:///./casbin.db", connect_args={"check_same_thread": False})
adapter = Adapter(engine)
enforcer = casbin.Enforcer("app_model.conf", adapter)

# 1. 动态写入策略（自动更新内存并持久化到 casbin_rule 表）
enforcer.add_policy("viewer", "ws-alpha", "/workspaces/:ws/docs/:id", "GET", "allow")
enforcer.add_policy("editor", "ws-alpha", "/workspaces/:ws/docs/:id", "^(GET|DELETE)$", "allow")
enforcer.add_grouping_policy("alice", "editor", "ws-alpha")
enforcer.add_grouping_policy("bob", "viewer", "ws-alpha")

# 2. 常用查询：查看域内角色、角色直挂权限与用户实际继承权限
enforcer.get_roles_for_user_in_domain("alice", "ws-alpha")           # ['editor']
enforcer.get_permissions_for_user_in_domain("editor", "ws-alpha")    # [['editor', 'ws-alpha', ...]]
enforcer.get_permissions_for_user_in_domain("alice", "ws-alpha")     # []（只查直接挂在用户上的规则）
enforcer.get_implicit_permissions_for_user("alice", "ws-alpha")      # [['editor', 'ws-alpha', ...]]
```

留意最后两行查询的差别：RBAC 体系里权限几乎都挂在角色上，给前端拉取某用户在当前工作区的全量权限时，要调用 `get_implicit_permissions_for_user("alice", "ws-alpha")`，而不是只查直挂策略的 `get_permissions_for_user_in_domain`。

:::tip[全异步 FastAPI 项目的替换方式]
如果服务全程基于异步 SQLAlchemy（`AsyncSession`），可以切换到 `casbin.AsyncEnforcer` 配合 `casbin-async-sqlalchemy-adapter`。`model.conf` 与规则表结构完全不变，只需在 `await enforcer.load_policy()`、`await enforcer.enforce(...)` 等调用处使用异步写法。
:::

### 2. 接入 FastAPI 鉴权依赖

在 FastAPI 里，把认证与授权拆成两个串联的 `Depends` 最清晰：第一层负责校验登录态（未登录返回 `401`），第二层只管调用 `enforcer.enforce(...)`（无权限返回 `403`），路由函数本身保持干净：

```python
from fastapi import Depends, FastAPI, Header, HTTPException, Request, status

app = FastAPI()

def get_current_user(x_user: str = Header(...)) -> str:
    return x_user  # 生产环境替换为校验 JWT / Session，失败抛 401

def authorize(request: Request, ws: str, user: str = Depends(get_current_user)) -> str:
    if not enforcer.enforce(user, ws, request.url.path, request.method):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Forbidden")
    return user

@app.delete("/workspaces/{ws}/docs/{doc_id}")
def delete_doc(ws: str, doc_id: str, user: str = Depends(authorize)):
    return {"deleted": doc_id, "by": user}
```

### 3. 生产落地的五大核心原则与边界

上线前把下面五条原则对齐，能省掉后面绝大多数返工：

1. **分离原则（只做授权，不做认证）**：把密码校验、JWT 签发、用户与角色资料表留在业务层；每次请求先确认 `sub` 与 `dom`，再交给 Casbin 做决策。
2. **模型优先原则（先定模型，再填规则）**：动手写策略前先想清租户隔离和继承层次。多租户 SaaS 直接从 **RBAC with Domains** 起步，比后期给单租户模型硬打补丁省心得多。
3. **持久化原则（必须接 Adapter）**：`Enforcer` 本身是无状态的内存执行器，上线必须通过 Adapter 落库，并在服务启动初始化时把 `casbin_rule` 表加载进内存。
4. **动态管理原则（通过 API 维护，不手改 CSV）**：`.csv` 只适合本地测试或初始种子数据；线上角色赋权、回收和黑名单调整应由管理后台调用 `add_policy`、`remove_policy`、`add_grouping_policy` 等 API 动态完成。
5. **分布式同步原则（多实例要配 Watcher）**：多 Worker 或多容器部署时，A 节点调用 `add_policy()` 写库后，B 节点内存里的规则不会自动更新。分布式环境下应接入 Watcher（如 Redis Pub/Sub Watcher）广播变更通知，让其他节点及时触发 `load_policy()`。

最后还要守住一条**数据查询边界**：Casbin 擅长回答单次请求「能不能做」，但遇到「分页查出当前用户可见的 1 万篇文档」时，不应该把整表数据拉到 Python 里逐条 `enforce()`，列表的行级数据过滤仍然应该下推给数据库的 `WHERE` 条件（例如按工作区成员关系和 `owner_id` 索引直接筛选）。
