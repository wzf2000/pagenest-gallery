import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {createServer} from 'node:http';
let browser,server;
const report={ok:false,phase:'input',credentials_or_urls_logged:false};
try {
  const input=JSON.parse(fs.readFileSync(0,'utf8'));
  const parsed=new URL(input.url);
  if(parsed.protocol!=='https:'||!parsed.searchParams.has('x-oss-signature'))throw new Error('Invalid capability');
  report.capability_seconds_remaining_at_start=Math.floor((Date.parse(parsed.searchParams.get('response-expires'))-Date.now())/1000);
  report.phase='browser_launch';
  const {chromium}=await import(process.env.PLAYWRIGHT_CORE_PATH ? pathToFileURL(process.env.PLAYWRIGHT_CORE_PATH).href : 'playwright-core');
  browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_BIN||'',args:['--no-sandbox','--disable-dev-shm-usage','--proxy-server=direct://','--proxy-bypass-list=*']});
  const page=await browser.newPage();
  const cdp=await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  const targets=new Set();let cacheEvents=0;let responses=0;let requests=0;let actualNetworkResponses=0;let firstStatus=null;let conditionals=0;
  cdp.on('Network.requestWillBeSent',event=>{if(event.request.url===input.url){targets.add(event.requestId);requests++;}});
  cdp.on('Network.requestServedFromCache',event=>{if(targets.has(event.requestId))cacheEvents++;});
  cdp.on('Network.responseReceived',event=>{if(event.response.url===input.url){responses++;firstStatus??=event.response.status;report.first_status=firstStatus;if(event.response.fromDiskCache)cacheEvents++;}});
  cdp.on('Network.responseReceivedExtraInfo',event=>{if(targets.has(event.requestId)){actualNetworkResponses++;if(event.statusCode===304)conditionals++;}});
  // Routing through Playwright disables HTTP cache. Use two real documents on
  // one loopback-only site instead; the private image still comes from OSS.
  const escape=value=>value.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;');
  server=createServer((request,response)=>{
    if(!['/first','/second'].includes(request.url)){response.writeHead(404);response.end();return;}
    response.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
    response.end('<!doctype html><html><head><meta name="referrer" content="no-referrer"></head><body><p>'+request.url+'</p><img id="probe" alt="Synthetic cache probe" src="'+escape(input.url)+'"></body></html>');
  });
  await new Promise((resolve,reject)=>server.listen(0,'127.0.0.1',resolve).once('error',reject));
  const base='http://127.0.0.1:'+server.address().port;
  const show=async(path)=>{
    await page.goto(base+path,{waitUntil:'load',timeout:15000});
    return await page.locator('#probe').evaluate(image=>image.complete&&image.naturalWidth===1&&image.naturalHeight===1);
  };
  report.phase='first_document';
  if(!await show('/first'))throw new Error('Initial synthetic image failed');
  report.initial_image_decoded=true;
  await page.waitForTimeout(150);
  const beforeWarm={requests,responses,actualNetworkResponses,cacheEvents,conditionals};
  await page.waitForTimeout(1100);
  report.phase='second_document';
  if(!await show('/second'))throw new Error('Warm synthetic image failed');
  report.warm_image_decoded=true;
  await page.waitForTimeout(150);
  // Chromium can reuse a decoded image without issuing any second request;
  // that path emits no Network.requestServedFromCache event at all.
  const decodedReuse=beforeWarm.requests>0&&requests===beforeWarm.requests&&actualNetworkResponses===beforeWarm.actualNetworkResponses;
  const httpReuse=cacheEvents>beforeWarm.cacheEvents&&actualNetworkResponses===beforeWarm.actualNetworkResponses;
  const conditionalReuse=conditionals>beforeWarm.conditionals&&actualNetworkResponses-beforeWarm.actualNetworkResponses===conditionals-beforeWarm.conditionals;
  Object.assign(report,{first_status:firstStatus,request_events_before_warm:beforeWarm.requests,request_events_after_warm:requests,
    network_responses_before_warm:beforeWarm.actualNetworkResponses,network_responses_after_warm:actualNetworkResponses,
    cache_events:cacheEvents,decoded_memory_reuse:decodedReuse,http_cache_reuse:httpReuse,conditional_cache_reuse:conditionalReuse,
    document_navigations:2,same_top_level_origin:true,request_interception_used:false,
    capability_seconds_remaining_at_end:Math.floor((Date.parse(parsed.searchParams.get('response-expires'))-Date.now())/1000)});
  report.phase='cache_evidence';
  if(!decodedReuse&&!httpReuse&&!conditionalReuse)throw new Error('No browser reuse evidence');
  Object.assign(report,{ok:true,phase:'complete',synthetic_image_decoded_twice:true,warm_body_reused_from_browser_cache:true,proxy_used:false});
  process.stdout.write(JSON.stringify(report)+'\n');
}catch{process.stdout.write(JSON.stringify(report)+'\n');process.exitCode=1;}
finally{await browser?.close();if(server)await new Promise(resolve=>server.close(resolve));}
