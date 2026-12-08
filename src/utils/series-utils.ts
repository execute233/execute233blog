import type { CollectionEntry } from "astro:content";
import { getSeriesConfig, type SeriesConfig, seriesList } from "@/data/series";

type Post = CollectionEntry<"posts">;

export interface SeriesCollection {
	series: SeriesConfig;
	posts: Post[];
	date: Date;
	words: number;
	minutes: number;
}

export type FeedItem =
	| {
			kind: "post";
			post: Post;
			date: Date;
			words: number;
			minutes: number;
			excerpt: string;
	  }
	| ({
			kind: "series";
	  } & SeriesCollection);

export function getChapterTitle(post: Post): string {
	return post.data.series?.title?.trim() || post.data.title;
}

export function getChapterDescription(post: Post, excerpt = ""): string {
	return post.data.series?.desc?.trim() || post.data.description || excerpt;
}

export function validateSeriesPosts(posts: Post[]): void {
	const seenOrders = new Map<string, Set<number>>();
	for (const post of posts) {
		const meta = post.data.series;
		if (!meta) continue;
		if (post.data.tabGroup) {
			throw new Error(
				`Post "${post.id}" cannot belong to both tabGroup and series`,
			);
		}
		const config = getSeriesConfig(meta.id);
		if (!config) {
			throw new Error(`Unknown series id "${meta.id}" in "${post.id}"`);
		}
		if (post.data.section !== config.section) {
			throw new Error(
				`Series section mismatch in "${post.id}": expected "${config.section}", got "${post.data.section}"`,
			);
		}
		const orders = seenOrders.get(meta.id) ?? new Set<number>();
		if (orders.has(meta.order)) {
			throw new Error(
				`Duplicate order ${meta.order} in series "${meta.id}" (${post.id})`,
			);
		}
		orders.add(meta.order);
		seenOrders.set(meta.id, orders);
	}
}

async function getPostStats(post: Post) {
	const rendered = await post.render();
	return {
		words: rendered.remarkPluginFrontmatter.words ?? 0,
		minutes: rendered.remarkPluginFrontmatter.minutes ?? 0,
		excerpt: rendered.remarkPluginFrontmatter.excerpt ?? "",
	};
}

async function toSeriesCollection(
	series: SeriesConfig,
	posts: Post[],
): Promise<SeriesCollection> {
	const ordered = [...posts].sort(
		(a, b) => (a.data.series?.order ?? 0) - (b.data.series?.order ?? 0),
	);
	const stats = await Promise.all(ordered.map((post) => getPostStats(post)));
	const latestTimestamp = Math.max(
		...ordered.map((post) => new Date(post.data.published).getTime()),
	);
	return {
		series,
		posts: ordered,
		date: new Date(latestTimestamp),
		words: stats.reduce((sum, item) => sum + item.words, 0),
		minutes: stats.reduce((sum, item) => sum + item.minutes, 0),
	};
}

export async function buildSeriesCollections(
	posts: Post[],
): Promise<SeriesCollection[]> {
	const grouped = new Map<string, Post[]>();
	for (const post of posts) {
		const id = post.data.series?.id;
		if (!id) continue;
		const list = grouped.get(id) ?? [];
		list.push(post);
		grouped.set(id, list);
	}
	const collections: SeriesCollection[] = [];
	for (const series of seriesList) {
		const members = grouped.get(series.id);
		if (!members || members.length === 0) continue;
		collections.push(await toSeriesCollection(series, members));
	}
	return collections;
}

export async function buildFeedItems(posts: Post[]): Promise<FeedItem[]> {
	const standalonePosts = posts.filter((post) => !post.data.series);
	const [standaloneStats, seriesCollections] = await Promise.all([
		Promise.all(standalonePosts.map((post) => getPostStats(post))),
		buildSeriesCollections(posts),
	]);

	const items: FeedItem[] = [
		...standalonePosts.map((post, index) => ({
			kind: "post" as const,
			post,
			date: new Date(post.data.published),
			words: standaloneStats[index].words,
			minutes: standaloneStats[index].minutes,
			excerpt: standaloneStats[index].excerpt,
		})),
		...seriesCollections.map((collection) => ({
			kind: "series" as const,
			...collection,
		})),
	];

	return items.sort((a, b) => {
		const diff = b.date.getTime() - a.date.getTime();
		if (diff !== 0) return diff;
		const keyA = a.kind === "series" ? a.series.slug : a.post.slug;
		const keyB = b.kind === "series" ? b.series.slug : b.post.slug;
		return keyA.localeCompare(keyB);
	});
}
