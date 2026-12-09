import {checkRound} from './ux13-check-lib.mjs';
await checkRound(2,async({page,go,note,assert})=>{
 await go('/explore/recent','.image-card[data-id]');
 await page.locator('#top-search-toggle').click();assert.equal(await page.locator('#top-search-toggle').getAttribute('aria-expanded'),'true');await page.locator('#top-search-form input').fill('山野');
 await page.locator('.search-clear').click();note('Clear empties keyword and retains input focus',await page.locator('#top-search-form input').inputValue()===''&&await page.locator('#top-search-form input').evaluate(n=>document.activeElement===n));
 await page.keyboard.press('Escape');note('Escape closes and restores search opener',await page.locator('#top-search-form').isHidden()&&await page.locator('#top-search-toggle').evaluate(n=>document.activeElement===n));
 await page.locator('#top-search-toggle').click();await page.locator('#view').click({position:{x:4,y:4}});note('Outside click closes and resets expanded state',await page.locator('#top-search-form').isHidden()&&await page.locator('#top-search-toggle').getAttribute('aria-expanded')==='false');
 await page.locator('#top-search-toggle').click();await page.locator('#top-search-form input').fill('山野');await page.locator('#top-search-form input').press('Enter');await page.waitForURL(u=>u.pathname==='/search/images'&&u.searchParams.get('q')==='山野');await page.locator('#advanced-search-form').waitFor();note('Submit preserves query and dismisses floating search',await page.locator('#top-search-form').isHidden());
});
