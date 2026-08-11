import type { APIRoute } from 'astro';
import { getAstroBackgroundManifest } from '../lib/immersive-backgrounds/astro-manifest';

export const prerender = true;

export const GET: APIRoute = async () => {
  const manifest = await getAstroBackgroundManifest();
  return new Response(`${JSON.stringify(manifest, null, 2)}\n`, {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
};
