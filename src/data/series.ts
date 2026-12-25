export type SeriesSection = "blog" | "learning";

export interface SeriesConfig {
	id: string;
	slug: string;
	title: string;
	description: string;
	section: SeriesSection;
	category?: string;
}

export const seriesList: SeriesConfig[] = [
	{
		id: "openwrt-network",
		slug: "openwrt-network",
		title: "从 OpenWRT 到计网",
		description:
			"顺着真实 OpenWrt 路由器里的网桥、路由表、NAT、HTTP/2、QUIC、Wi-Fi 与 IPv6，把计算机网络从链路层到应用层串起来。",
		section: "learning",
		category: "计算机网络",
	},
	{
		id: "linux-server",
		slug: "linux-server",
		title: "从一台服务器学 Linux",
		description:
			"从一台 Debian/Ubuntu 服务器出发，依次梳理文件系统、权限、Shell、systemd、日志、存储、网络排障、性能观测、安全与容器底层。",
		section: "learning",
		category: "Linux",
	},
];

const seriesById = new Map<string, SeriesConfig>();
const seriesBySlug = new Map<string, SeriesConfig>();

for (const series of seriesList) {
	if (seriesById.has(series.id)) {
		throw new Error(`Duplicate series id: ${series.id}`);
	}
	if (seriesBySlug.has(series.slug)) {
		throw new Error(`Duplicate series slug: ${series.slug}`);
	}
	seriesById.set(series.id, series);
	seriesBySlug.set(series.slug, series);
}

export function getSeriesConfig(id: string): SeriesConfig | undefined {
	return seriesById.get(id);
}

export function getSeriesConfigBySlug(slug: string): SeriesConfig | undefined {
	return seriesBySlug.get(slug);
}
