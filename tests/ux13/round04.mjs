import {checkRound} from './ux13-check-lib.mjs';
await checkRound(4,async({page,context,go,base,fixture,note,assert})=>{
 await go('/album/'+fixture.primary_album_id,'.image-card[data-id]');await page.locator('#top-upload').click();await page.locator('#upload-dialog[open]').waitFor();
 const picture=await(await context.request.get(base+'/media/'+fixture.image_id+'/original')).body();await page.locator('#upload-files').setInputFiles({name:'待上传照片.jpg',mimeType:'image/jpeg',buffer:picture});await page.locator('#upload-options').evaluate(n=>n.open=true);await page.locator('#upload-visibility').selectOption('private');
 await page.keyboard.press('Escape');await page.locator('#upload-discard-dialog[open]').waitFor();note('Escape requests a deliberate choice instead of losing queue',await page.locator('#upload-dialog').evaluate(n=>n.open));
 await page.getByRole('button',{name:'继续上传',exact:true}).click();await page.locator('#upload-discard-dialog').waitFor({state:'detached'});note('Keep preserves selected file and privacy option',await page.locator('#upload-list .upload-queue-item').count()===1&&await page.locator('#upload-visibility').inputValue()==='private');
 await page.locator('#upload-dialog [data-close]').click();await page.locator('#upload-discard-dialog[open]').waitFor();note('Close button has the same protection as Escape');await page.getByRole('button',{name:'放弃并关闭',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('#upload-dialog').open);
 await page.locator('#top-upload').click();note('Explicit discard clears the queue',await page.locator('#upload-list .upload-queue-item').count()===0);await page.keyboard.press('Escape');
});
