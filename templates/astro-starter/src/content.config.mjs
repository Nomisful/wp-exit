import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

// Frontmatter is written by wp-exit (JSON, which is valid YAML) and edited by the owner skills.
const schema = z.object({ path: z.string(), title: z.string() }).passthrough();
const collection = (dir) => defineCollection({ loader: glob({ pattern: '**/*.md', base: `./src/content/${dir}` }), schema });

export const collections = {
  pages: collection('pages'),
  posts: collection('posts'),
  archives: collection('archives'),
};
