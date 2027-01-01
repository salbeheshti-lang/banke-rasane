type HtmlNode = { tag: string; attrs: Record<string,string>; children: Array<HtmlNode|string>; skipped: boolean };
const VOID_TAGS = new Set(['area','base','br','col','embed','hr','img','input','link','meta','param','source','track','wbr']);
const NON_CONTENT_TAGS = new Set(['head','title','script','style','noscript','svg','iframe','form','nav','footer','aside','button','input','select','textarea','option','canvas','template','dialog']);
const PRIMARY_CONTENT_CLASS = /(?:^|[\s_-])(?:entry-content|post-content|article-content|article-body|story-body|story-content|td-post-content|single-content|post-body|article__body|content__body)(?:$|[\s_-])/i;
const PAGE_CHROME_CLASS = /(?:^|[\s_-])(?:ad|ads|ad-slot|ad-container|advert|advertisement|sponsor|sponsored|promo|promotion|newsletter|cookie|consent|social|share|related|recommended|sidebar|breadcrumb|pagination|comments?|subscribe|popup|modal|sticky|widget|trending|popular|masthead|site-header|site-footer|primary-nav|secondary-nav|navigation|navbar|nav-menu|site-nav|top-nav|menu|search-form|author-bio)(?:$|[\s_-])/i;
const BLOCK_TAGS = new Set(['article','section','div','p','h1','h2','h3','h4','h5','h6','li','blockquote','pre','br','tr','td','th','figcaption']);
function decodePublisherEntities(value: string): string {
  return value.replace(/&nbsp;|&#160;|&#xA0;/gi,' ').replace(/&amp;/gi,'&').replace(/&quot;|&#34;|&#x22;/gi,'"').replace(/&apos;|&#39;|&#x27;/gi,"'").replace(/&lt;/gi,'<').replace(/&gt;/gi,'>')
    .replace(/&#(\d+);/g,(_m,d:string)=>{const n=Number(d);return Number.isFinite(n)&&n>0&&n<=0x10ffff?String.fromCodePoint(n):' ';})
    .replace(/&#x([0-9a-f]+);/gi,(_m,h:string)=>{const n=Number.parseInt(h,16);return Number.isFinite(n)&&n>0&&n<=0x10ffff?String.fromCodePoint(n):' ';});
}
/** Extract semantic article/main content and discard navigation, ads and page chrome. */
function extractPublisherArticleText(html: string): string {
  const root: HtmlNode={tag:'root',attrs:{},children:[],skipped:false};
  const stack: HtmlNode[]=[root];
  const tokens=String(html||'').match(/<!--[\s\S]*?-->|<![^>]*>|<\/?[a-z][^>]*>|[^<]+|</gi)||[];
  for(const token of tokens){
    if(token.startsWith('<!--')||/^<!/i.test(token))continue;
    const m=token.match(/^<\s*(\/?)\s*([a-z][\w:-]*)\b([\s\S]*?)>$/i);
    if(!m){if(!stack[stack.length-1].skipped&&token.trim())stack[stack.length-1].children.push(decodePublisherEntities(token));continue;}
    const closing=m[1]==='/';const tag=m[2].toLowerCase();
    if(closing){for(let i=stack.length-1;i>0;i--){if(stack[i].tag===tag){stack.length=i;break;}}continue;}
    const raw=m[3]||'';const attrs:Record<string,string>={};
    for(const a of raw.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g))attrs[String(a[1]).toLowerCase()]=decodePublisherEntities(String(a[2]??a[3]??a[4]??''));
    const parent=stack[stack.length-1];
    const insideArticle=stack.some(n=>n.tag==='article'||n.tag==='main'||PRIMARY_CONTENT_CLASS.test(n.attrs.class||''));
    const classAndId=[attrs.class,attrs.id].filter(Boolean).join(' ');const role=String(attrs.role||'').toLowerCase();
    const chrome=PAGE_CHROME_CLASS.test(classAndId)||/^(?:navigation|menu|complementary|contentinfo)$/.test(role)||attrs['data-ad']!==undefined||attrs['data-ad-slot']!==undefined||Boolean(attrs['aria-label']&&/advertisement|primary navigation|site navigation|social links|related articles/i.test(attrs['aria-label']));
    const node:HtmlNode={tag,attrs,children:[],skipped:parent.skipped||NON_CONTENT_TAGS.has(tag)||chrome||(tag==='header'&&!insideArticle)};
    parent.children.push(node);if(!VOID_TAGS.has(tag)&&!/\/\s*$/.test(raw))stack.push(node);
  }
  const getText=(node:HtmlNode):string=>node.skipped?'':(BLOCK_TAGS.has(node.tag)?'\n':'')+node.children.map(c=>typeof c==='string'?c:getText(c)).join('')+(BLOCK_TAGS.has(node.tag)?'\n':'');
  const candidates:Array<{node:HtmlNode;priority:number}>=[];
  const visit=(node:HtmlNode)=>{if(node.skipped)return;const classes=[node.attrs.class,node.attrs.id].filter(Boolean).join(' ');if(node.tag==='article')candidates.push({node,priority:5});else if(PRIMARY_CONTENT_CLASS.test(classes))candidates.push({node,priority:4});else if(node.tag==='main')candidates.push({node,priority:2});for(const child of node.children)if(typeof child!=='string')visit(child);};
  visit(root);
  const measured=candidates.map(c=>({...c,text:getText(c.node).replace(/[ \t]+/g,' ').replace(/\n[ \t]+/g,'\n').replace(/\n{3,}/g,'\n\n').trim()})).filter(c=>c.text.length>=120);
  measured.sort((a,b)=>b.priority-a.priority||b.text.length-a.text.length);
  const selected=measured[0]?.text||getText(root);
  const seen=new Set<string>();const paragraphs:string[]=[];
  for(const line of selected.split(/\n+/).map(v=>v.replace(/\s+/g,' ').trim()).filter(Boolean)){const key=line.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();if(key&&!seen.has(key)){seen.add(key);paragraphs.push(line);}}
  return paragraphs.join('\n').slice(0,18000);
}
export { extractPublisherArticleText };
