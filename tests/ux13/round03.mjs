import {checkRound} from './ux13-check-lib.mjs';
await checkRound(3,async({page,go,note,assert,fixture})=>{
 await go('/album/'+fixture.primary_album_id,'.image-card[data-id]');await page.locator('#top-upload').click();await page.locator('#upload-dialog[open]').waitFor();
 await page.evaluate(()=>{const input=document.querySelector('#upload-files'),data=new DataTransfer();data.items.add(new File(['valid-placeholder'],'保留.jpg',{type:'image/jpeg',lastModified:1}));data.items.add(new File(['text'],'不支持.txt',{type:'text/plain'}));data.items.add(new File(['x'.repeat(11*1024*1024)],'过大.jpg',{type:'image/jpeg'}));data.items.add(new File([],'空文件.png',{type:'image/png'}));input.files=data.files;input.dispatchEvent(new Event('change',{bubbles:true}));});
 await page.locator('#upload-selection-feedback').waitFor();note('Only valid nonempty file enters queue',await page.locator('#upload-list .upload-queue-item').count()===1);const text=await page.locator('#upload-selection-feedback').innerText();note('Skipped filenames and distinct reasons are visible',text.includes('不支持.txt')&&text.includes('过大.jpg')&&text.includes('空文件.png')&&text.includes('跳过 3'));
 note('Valid file remains available for upload',await page.locator('#upload-list').innerText().then(t=>t.includes('保留.jpg')));
});
