import { defineCollection, z } from "astro:content";

const postsCollection = defineCollection({
	schema: z.object({
		title: z.string(),
		section: z.enum(["blog", "learning"]).default("blog"),
		published: z.date(),
		updated: z.date().optional(),
		draft: z.boolean().optional().default(false),
		description: z.string().optional().default(""),
		image: z.string().optional().default(""),
		tags: z.array(z.string()).optional().default([]),
		category: z.string().optional().nullable().default(""),
		lang: z.string().optional().default(""),
		verified: z.date().optional(),
		series: z
			.object({
				id: z.string().regex(/^[a-z0-9-]+$/),
				order: z.number().int().positive(),
				title: z.string().min(1).optional(),
				desc: z.string().optional(),
			})
			.optional(),
		tabGroup: z
			.object({
				slug: z.string().regex(/^[a-z0-9-]+(?:\/[a-z0-9-]+)*$/),
				title: z.string(),
				id: z.string().regex(/^[a-z0-9-]+$/),
				label: z.string(),
				order: z.number().int().nonnegative(),
			})
			.optional(),

		/* For internal use */
		prevTitle: z.string().default(""),
		prevSlug: z.string().default(""),
		nextTitle: z.string().default(""),
		nextSlug: z.string().default(""),
	}),
});
const specCollection = defineCollection({
	schema: z.object({}),
});
export const collections = {
	posts: postsCollection,
	spec: specCollection,
};
