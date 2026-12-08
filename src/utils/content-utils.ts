import { type CollectionEntry, getCollection } from "astro:content";
import I18nKey from "@i18n/i18nKey";
import { i18n } from "@i18n/translation";
import { getCategoryUrl } from "@utils/url-utils.ts";
import { groupPosts, hasPostTabs } from "./post-grouping";
import {
	buildFeedItems,
	buildSeriesCollections,
	type FeedItem,
	type SeriesCollection,
	validateSeriesPosts,
} from "./series-utils";

// // Retrieve posts and sort them by publication date
export type PostSection = "blog" | "learning";

async function getRawSortedPosts(section?: PostSection) {
	const groupedPosts = groupPosts(await getCollection("posts"));
	validateSeriesPosts(groupedPosts);

	const allBlogPosts = groupedPosts.filter(({ data }) => {
		return (
			(!import.meta.env.PROD || !data.draft) &&
			(!section || data.section === section)
		);
	});

	const sorted = allBlogPosts.sort((a, b) => {
		const dateA = new Date(a.data.published);
		const dateB = new Date(b.data.published);
		if (dateA.getTime() !== dateB.getTime()) {
			return dateA > dateB ? -1 : 1;
		}
		return (b.data.series?.order ?? 0) - (a.data.series?.order ?? 0);
	});
	return sorted;
}

export async function getFeedItems(section?: PostSection): Promise<FeedItem[]> {
	return buildFeedItems(await getRawSortedPosts(section));
}

export async function getAllSeries(): Promise<SeriesCollection[]> {
	return buildSeriesCollections(await getRawSortedPosts());
}

export async function getSeriesChapters(
	seriesId: string,
): Promise<CollectionEntry<"posts">[]> {
	const posts = await getRawSortedPosts();
	return posts
		.filter((post) => post.data.series?.id === seriesId)
		.sort((a, b) => (a.data.series?.order ?? 0) - (b.data.series?.order ?? 0));
}

export async function getPostVariants(post: CollectionEntry<"posts">) {
	const group = post.data.tabGroup;
	if (!group) return [post];
	const variants = await getCollection(
		"posts",
		({ data }) => data.tabGroup?.slug === group.slug,
	);
	return variants
		.filter(hasPostTabs)
		.sort((a, b) => a.data.tabGroup.order - b.data.tabGroup.order);
}

export async function getSortedPosts(section?: PostSection) {
	const sorted = await getRawSortedPosts(section);

	// 详情页仍使用原 URL，但独立文章的上一篇／下一篇只在同一栏目的非合集文章内关联。
	for (const name of ["blog", "learning"] as const) {
		const entries = sorted.filter(
			(entry) => entry.data.section === name && !entry.data.series,
		);
		for (const [index, entry] of entries.entries()) {
			const newer = entries[index - 1];
			const older = entries[index + 1];
			entry.data.nextSlug = newer?.slug ?? "";
			entry.data.nextTitle = newer?.data.title ?? "";
			entry.data.prevSlug = older?.slug ?? "";
			entry.data.prevTitle = older?.data.title ?? "";
		}
	}

	return sorted;
}

export type PostForList = {
	slug: string;
	data: CollectionEntry<"posts">["data"];
};

export async function getSortedPostsList(): Promise<PostForList[]> {
	const sortedFullPosts = await getRawSortedPosts();

	// delete post.body
	const sortedPostsList = sortedFullPosts.map((post) => ({
		slug: post.slug,
		data: post.data,
	}));

	return sortedPostsList;
}

export type Tag = {
	name: string;
	count: number;
};

export async function getTagList(): Promise<Tag[]> {
	const allBlogPosts = await getRawSortedPosts();

	const countMap: { [key: string]: number } = {};
	allBlogPosts.forEach((post: { data: { tags: string[] } }) => {
		post.data.tags.forEach((tag: string) => {
			if (!countMap[tag]) countMap[tag] = 0;
			countMap[tag]++;
		});
	});

	// sort tags
	const keys: string[] = Object.keys(countMap).sort((a, b) => {
		return a.toLowerCase().localeCompare(b.toLowerCase());
	});

	return keys.map((key) => ({ name: key, count: countMap[key] }));
}

export type Category = {
	name: string;
	count: number;
	url: string;
};

export async function getCategoryList(): Promise<Category[]> {
	const allBlogPosts = await getRawSortedPosts();
	const count: { [key: string]: number } = {};
	allBlogPosts.forEach((post: { data: { category: string | null } }) => {
		if (!post.data.category) {
			const ucKey = i18n(I18nKey.uncategorized);
			count[ucKey] = count[ucKey] ? count[ucKey] + 1 : 1;
			return;
		}

		const categoryName =
			typeof post.data.category === "string"
				? post.data.category.trim()
				: String(post.data.category).trim();

		count[categoryName] = count[categoryName] ? count[categoryName] + 1 : 1;
	});

	const lst = Object.keys(count).sort((a, b) => {
		return a.toLowerCase().localeCompare(b.toLowerCase());
	});

	const ret: Category[] = [];
	for (const c of lst) {
		ret.push({
			name: c,
			count: count[c],
			url: getCategoryUrl(c),
		});
	}
	return ret;
}
