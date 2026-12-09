import { chromium } from 'playwright-core';
import { readFile,writeFile,mkdir,readdir } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
const args=Object.fromEntries(process.argv.slice(2).reduce((a,v,i,all)=>{if(v.startsWith('--'))a.push([v.slice(2),all[i+1]]);return a;},[]));
const base=args.base, fixture=JSON.parse(await readFile(args.fixture,'utf8')), output=args.output;
await mkdir(output,{recursive:true});
const browser=await chromium.launch({executablePath:'',headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
const context=await browser.newContext({viewport:{width:1440,height:1000},deviceScaleFactor:1});
const page=await context.newPage(), errors=[], requests=[];let route='setup';
if(args.network==='wan'){const cdp=await context.newCDPSession(page);await cdp.send('Network.enable');await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:80,downloadThroughput:4*1024*1024/8,uploadThroughput:2*1024*1024/8,connectionType:'cellular4g'});}
page.on('pageerror',e=>errors.push({route,message:e.message}));
page.on('request',r=>requests.push({route,path:new URL(r.url()).pathname,resource:r.resourceType()}));
const report={ok:false,label:args.label,synthetic_only:true,base,network:args.network==='wan'?{latency_ms:80,download_mbps:4,upload_mbps:2}:{local:true},metrics:[],screenshots:[],errors};
const login=fixture.login||fixture.user||fixture;
const username=login.username||'ux12_viewer', password=login.password||'Ux12-visual-password-2026';
let token;
async function api(path,options={}){const r=await page.request.fetch(base+path,options);if(!r.ok())throw new Error(`${r.status()} ${path}`);return r.json();}
async function ready(selector){await page.locator(selector).first().waitFor({timeout:60000});}
async function settleImages(){await page.waitForFunction(()=>Array.from(document.images).filter(i=>{const r=i.getBoundingClientRect();return r.width&&r.height&&r.bottom>0&&r.top<innerHeight;}).every(i=>i.complete&&i.naturalWidth>0),{},{timeout:30000});await page.evaluate(async()=>{const visible=Array.from(document.images).filter(i=>{const r=i.getBoundingClientRect();return r.width&&r.height&&r.bottom>0&&r.top<innerHeight;});await Promise.all(visible.map(i=>i.decode()));await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));});}
async function capture(name,path,selector,width=1440,height=1000){route=name;await page.setViewportSize({width,height});const before=requests.length,t=performance.now();await page.goto(base+path);await ready(selector);await settleImages();const elapsed=performance.now()-t;await page.screenshot({path:output+'/'+name+'.png',fullPage:false});const m=await page.evaluate(()=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,domNodes:document.querySelectorAll('*').length,visibleImages:Array.from(document.images).filter(i=>{const r=i.getBoundingClientRect();return r.width&&r.height&&r.bottom>0&&r.top<innerHeight;}).length,allImages:document.images.length,headerHeight:document.querySelector('#top-bar')?.getBoundingClientRect().height||0}));report.screenshots.push(name+'.png');report.metrics.push({name,elapsed_ms:Math.round(elapsed),requests:requests.slice(before),...m});await writeFile(output+'/progress.json',JSON.stringify(report,null,2));}
try{
 const session=await api('/api/session');token=session.csrf;
 await api('/api/auth/login',{method:'POST',headers:{'X-CSRF-Token':token},data:{username,password}});
 const albums=await api('/api/albums?scope=mine');const primary=fixture.primary_album_id||fixture.album_id||albums.items.find(a=>!a.locked)?.id;
 const gallery=await api('/api/images?scope=mine');const imageId=fixture.primary_image_id||fixture.image_id||gallery.items[0].id;
 await capture('gallery-desktop','/user/'+username,'.image-card');
 await capture('album-desktop','/album/'+primary,'.image-card');
 await capture('albums-desktop','/user/'+username+'/albums','.album-card');
 await capture('viewer-desktop','/image/'+imageId,'.viewer-page');
 await capture('upload-empty-desktop','/upload','#upload-dialog');
 let files=fixture.upload_files||fixture.media_files||[];
 if(!files.length){const found=[];async function scan(dir){for(const e of await readdir(dir,{withFileTypes:true})){if(found.length>=3)return;const p=dir+'/'+e.name;if(e.isDirectory())await scan(p);else if(/\.jpg$/.test(e.name)&&!/[.](?:md|th)[.]jpg$/.test(e.name))found.push(p);}}await scan(fixture.runtime+'/media');files=found;}
 const uploadPaths=files.slice(0,3).map(v=>typeof v==='string'?v:v.path).filter(Boolean);
 if(uploadPaths.length){await page.locator('#upload-file').count().then(async n=>{if(n)await page.locator('#upload-file').setInputFiles(uploadPaths);else await page.locator('#upload-file-input, input[type=file]').first().setInputFiles(uploadPaths);});await settleImages();await page.screenshot({path:output+'/upload-queue-desktop.png'});report.screenshots.push('upload-queue-desktop.png');await page.locator('#upload-form button[type=submit]').click();await page.locator('#upload-results:not([hidden])').waitFor({timeout:30000});await settleImages();await page.screenshot({path:output+'/upload-complete-desktop.png'});report.screenshots.push('upload-complete-desktop.png');}
 await capture('gallery-mobile','/user/'+username,'.image-card',390,844);
 await capture('album-mobile','/album/'+primary,'.image-card',390,844);
 await capture('viewer-mobile','/image/'+imageId,'.viewer-page',390,844);
 await capture('upload-empty-mobile','/upload','#upload-dialog',390,844);
 // Separate API timing from image decode/layout; exact same seeded set for both revisions.
 for(const [name,path]of [['gallery-api','/api/images?scope=mine'],['album-api','/api/images?album='+primary],['albums-api','/api/albums?scope=mine']]){
  const times=[];for(let i=0;i<4;i++){const t=performance.now();const r=await page.request.get(base+path,{timeout:60000});if(!r.ok())throw new Error(name+':'+r.status());const body=await r.body();times.push({elapsed_ms:Math.round((performance.now()-t)*100)/100,bytes:body.length});}report.metrics.push({name,runs:times});
 }
 // An in-app list -> image -> Back measures redundant route requests and restoration.
 await page.setViewportSize({width:1440,height:1000});await page.goto(base+'/album/'+primary);await ready('.image-card');await settleImages();
 await page.evaluate(()=>scrollTo(0,Math.min(500,document.documentElement.scrollHeight-innerHeight)));
 const before=requests.length;await page.locator('.image-card-link').first().click();await ready('.viewer-page, dialog.listing-viewer[open]');await page.goBack();await ready('.image-card');await settleImages();
 report.metrics.push({name:'album-back-navigation',requests:requests.slice(before),scrollY:await page.evaluate(()=>scrollY)});
 report.ok=errors.length===0&&report.metrics.filter(m=>m.width).every(m=>m.scrollWidth<=m.width+1);
}catch(e){report.failure={route,error:e.message};}
finally{await writeFile(output+'/report.json',JSON.stringify(report,null,2));await browser.close();}
console.log(JSON.stringify({ok:report.ok,label:report.label,report:output+'/report.json',screenshots:report.screenshots.length,errors:errors.length,failure:report.failure}));
process.exitCode=report.ok?0:1;
