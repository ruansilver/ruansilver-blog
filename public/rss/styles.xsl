<?xml version="1.0" encoding="UTF-8"?>
<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform">
  <xsl:output method="html" encoding="UTF-8" indent="yes" omit-xml-declaration="yes" doctype-system="about:legacy-compat"/>
  <xsl:template match="/">
    <html lang="zh-CN">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <meta name="robots" content="noindex"/>
        <title><xsl:value-of select="/rss/channel/title"/> · RSS 订阅源</title>
        <link rel="preconnect" href="https://fonts.googleapis.com"/>
        <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin="crossorigin"/>
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Big+Shoulders+Display:wght@700;800;900&amp;family=IBM+Plex+Mono:wght@400;500&amp;display=swap"/>
        <style>
          :root{
            --bg:#070A0B;--ink:#F0F2EE;--teal:#1AE3C9;--yellow:#FFE14D;
            --rule:rgba(240,242,238,.16);--soft:rgba(240,242,238,.56);
            --sans:-apple-system,"PingFang SC","Microsoft YaHei","Noto Sans SC",sans-serif;
            --serif:Georgia,"Songti SC","Noto Serif SC",serif;
            --disp:"Big Shoulders Display","PingFang SC",sans-serif;
            --mono:"IBM Plex Mono",ui-monospace,Menlo,monospace;
          }
          *{box-sizing:border-box;margin:0;padding:0}
          html{scroll-behavior:smooth}
          body{background:var(--bg);color:var(--ink);font-family:var(--sans);line-height:1.75;-webkit-font-smoothing:antialiased;min-height:100vh;position:relative;overflow-x:hidden}
          body::before{content:"";position:fixed;inset:0;z-index:0;pointer-events:none;background:radial-gradient(120% 90% at 8% 4%,rgba(26,227,201,.12),transparent 55%),radial-gradient(100% 80% at 96% 100%,rgba(255,225,77,.07),transparent 52%)}
          a{color:inherit;text-decoration:none}
          ::selection{background:var(--teal);color:var(--bg)}
          .wrap{position:relative;z-index:2;max-width:820px;margin:0 auto;padding:clamp(3.5rem,9vw,6rem) clamp(1.2rem,5vw,2.4rem) 5rem}
          .crop{position:fixed;width:20px;height:20px;z-index:5;pointer-events:none}
          .crop.tl{left:18px;top:18px;border-left:2px solid var(--teal);border-top:2px solid var(--teal)}
          .crop.tr{right:18px;top:18px;border-right:2px solid var(--teal);border-top:2px solid var(--teal)}
          .crop.bl{left:18px;bottom:18px;border-left:2px solid var(--teal);border-bottom:2px solid var(--teal)}
          .crop.br{right:18px;bottom:18px;border-right:2px solid var(--yellow);border-bottom:2px solid var(--yellow)}
          .kicker{font-family:var(--mono);font-size:.72rem;letter-spacing:.3em;text-transform:uppercase;color:var(--soft)}
          .kicker b{color:var(--teal);font-weight:600}
          .masthead{margin-bottom:2.6rem}
          .title{font-family:var(--disp);font-weight:900;font-size:clamp(3rem,13vw,6.2rem);line-height:.9;letter-spacing:.01em;margin:.55rem 0 0;text-transform:uppercase}
          .title .dot{color:var(--teal)}
          .lintel{height:3px;background:var(--teal);margin:.7rem 0 1.1rem;transform-origin:left center;animation:grow .9s cubic-bezier(.7,0,.2,1) both}
          @keyframes grow{from{transform:scaleX(0)}to{transform:scaleX(1)}}
          .desc{font-family:var(--serif);font-size:clamp(1.05rem,2.4vw,1.32rem);max-width:36ch}
          .mhmeta{font-family:var(--mono);font-size:.7rem;letter-spacing:.18em;color:var(--soft);margin-top:1.1rem;display:flex;gap:1.2rem;flex-wrap:wrap;text-transform:uppercase}
          .mhmeta .y{color:var(--yellow)}
          .sweep{height:6px;width:120px;background:var(--yellow);margin-top:1.3rem}
          .howto{border:1px solid var(--rule);border-radius:4px;padding:1.3rem 1.45rem;margin:2.4rem 0 3rem;background:rgba(240,242,238,.02)}
          .howto h2{font-family:var(--disp);font-weight:800;font-size:1.05rem;letter-spacing:.05em;text-transform:uppercase;margin-bottom:.65rem}
          .howto h2::before{content:"\21B3  ";color:var(--teal)}
          .howto p{font-size:.92rem;color:var(--soft);line-height:1.7;margin-bottom:.95rem}
          .howto b{color:var(--ink);font-weight:600}
          .feedurl{display:inline-block;font-family:var(--mono);font-size:.86rem;color:var(--teal);border:1px dashed var(--rule);border-radius:999px;padding:.42rem .95rem;word-break:break-all;transition:border-color .25s}
          .feedurl:hover{border-color:var(--teal)}
          .readers{font-family:var(--mono);font-size:.74rem;color:var(--soft);letter-spacing:.03em;margin-bottom:0}
          .lhead{display:flex;align-items:baseline;gap:.8rem;margin-bottom:.3rem}
          .lhead .ix{font-family:var(--mono);font-size:.76rem;color:var(--yellow);letter-spacing:.1em;white-space:nowrap}
          .lhead h2{font-family:var(--disp);font-weight:800;font-size:clamp(1.3rem,3.4vw,1.9rem);text-transform:uppercase;letter-spacing:.03em}
          .lhead .line{flex:1;height:2px;background:var(--rule)}
          .entry{display:block;padding:1.3rem 0;border-top:1px solid var(--rule)}
          .entry:first-of-type{border-top:none}
          .entry .num{font-family:var(--mono);font-size:.72rem;color:var(--soft);transition:color .25s}
          .entry .etitle{font-family:var(--serif);font-weight:700;font-size:clamp(1.2rem,2.6vw,1.55rem);line-height:1.32;margin:.28rem 0 .42rem;transition:color .28s,transform .32s cubic-bezier(.2,.8,.2,1)}
          .entry:hover .etitle{color:var(--teal);transform:translateX(8px)}
          .entry:hover .num{color:var(--yellow)}
          .entry .emeta{font-family:var(--mono);font-size:.74rem;color:var(--yellow);letter-spacing:.08em}
          .entry .edesc{font-family:var(--serif);font-size:.98rem;color:var(--soft);margin-top:.5rem;max-width:64ch;line-height:1.6}
          .foot{margin-top:3.5rem;padding-top:1.4rem;border-top:1px solid var(--rule);display:flex;justify-content:space-between;flex-wrap:wrap;gap:1rem;font-family:var(--mono);font-size:.72rem;letter-spacing:.1em;color:var(--soft);text-transform:uppercase}
          .foot a{color:var(--soft);transition:color .2s}
          .foot a:hover{color:var(--teal)}
          .foot .ar{display:inline-block;transition:transform .25s}
          .foot a:hover .ar{transform:translateX(-.35rem)}
          @media(max-width:600px){.crop{width:14px;height:14px}.mhmeta{gap:.75rem}.wrap{padding-top:4rem}}
        </style>
      </head>
      <body>
        <span class="crop tl"></span><span class="crop tr"></span><span class="crop bl"></span><span class="crop br"></span>
        <div class="wrap">
          <header class="masthead">
            <div class="kicker">⤵ RSS 订阅源 · <b>个人数字星球</b></div>
            <h1 class="title"><xsl:value-of select="/rss/channel/title"/><span class="dot">.</span></h1>
            <div class="lintel"></div>
            <p class="desc"><xsl:value-of select="/rss/channel/description"/></p>
            <div class="mhmeta">
              <span>RSS FEED</span>
              <span class="y">VOL 01</span>
              <span>EST. 2026</span>
              <span>N31°14′ · E121°28′</span>
            </div>
            <div class="sweep"></div>
          </header>

          <section class="howto">
            <h2>如何订阅</h2>
            <p>你现在看到的这一页，<b>就是本站的 RSS 订阅源</b>——这是浏览器对订阅源的默认呈现，并不是出错。把下面这个地址复制到任意 RSS 阅读器即可订阅；之后新的文章与随心会自动送达，无需再回来回刷。</p>
            <a class="feedurl" href="/rss.xml">https://ruansilver.com/rss.xml</a>
            <p class="readers">常用阅读器 · <b>NetNewsWire</b>（Mac / iOS，免费）· <b>Feedly</b> · <b>Inoreader</b> · <b>Reeder</b></p>
          </section>

          <div class="lhead">
            <span class="ix">// <xsl:value-of select="count(/rss/channel/item)"/> ENTRIES</span>
            <h2>最新更新</h2>
            <span class="line"></span>
          </div>

          <main>
            <xsl:for-each select="/rss/channel/item">
              <a class="entry" href="{link}">
                <span class="num"><xsl:number value="position()" format="01"/></span>
                <h3 class="etitle"><xsl:value-of select="title"/></h3>
                <div class="emeta"><xsl:value-of select="substring(pubDate, 6, 11)"/></div>
                <xsl:if test="description != ''">
                  <p class="edesc"><xsl:value-of select="description"/></p>
                </xsl:if>
              </a>
            </xsl:for-each>
          </main>

          <footer class="foot">
            <span>© 2026 <xsl:value-of select="/rss/channel/title"/> · 数字星球</span>
            <a href="/"><span class="ar">←</span> 返回 ruansilver.com</a>
          </footer>
        </div>
      </body>
    </html>
  </xsl:template>
</xsl:stylesheet>
