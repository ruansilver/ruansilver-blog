// 站点默认品牌卡（首页 / 关于 / 列表 / 星图 / 随心 共用）。构建期预渲染为 /og/default.png。
import type { APIRoute } from 'astro';
import { renderCard } from '../../lib/og/render';
import home from '../../data/home.json';

export const GET: APIRoute = async () => {
  const png = await renderCard({
    kicker: home.kicker,
    title: '设计 · 思考 · 记录',
    meta: `VOL.${home.meta.vol} · ${home.meta.year}`,
  });
  return new Response(new Uint8Array(png), {
    headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=31536000, immutable' },
  });
};
