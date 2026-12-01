import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { isTaobaoCollectionSearchRequest, selectMatchingCollectionTitle, selectMatchingCollectionEpisode } from '../../src/automation/episodes.js';

test('matches only the requested collection refresh, for GET and POST transport', () => {
  const title = '测试短剧';
  const data = new URLSearchParams({ data: JSON.stringify({keyword: title}) }).toString();
  const url = 'https://h5api.m.taobao.com/h5/mtop.taobao.media.guang.collection.listcollections/1.0/';
  assert.equal(isTaobaoCollectionSearchRequest(`${url}?${data}`, null, title), true);
  assert.equal(isTaobaoCollectionSearchRequest(url, data, title), true);
  assert.equal(isTaobaoCollectionSearchRequest(url, data, '其他剧'), false);
  assert.equal(isTaobaoCollectionSearchRequest(url, 'data=invalid', title), false);
});

test('refreshes a selected collection from 84 to 100 existing videos before selecting episodes 101 and 106', async () => {
  const browser = await chromium.launch({channel: 'chrome', headless: true});
  try {
    const page = await browser.newPage();
    let queries = 0;
    await page.route('https://fixture.test/**', async route => {
      if (route.request().url().includes('listcollections')) {
        queries++;
        await route.fulfill({json:{size:100}});
      } else await route.fulfill({contentType:'text/html; charset=utf-8',body:`
        <div id="root-container"><div class="collection"><div class="collection-main">
        <div id="title" class="next-select next-select-trigger"><em title="测试短剧">测试短剧</em><input role="combobox"></div>
        <div id="episode" class="next-select next-select-trigger"><em title="第85集">第85集</em><input role="combobox"></div>
        </div></div></div>
        <div class="next-overlay-inner" aria-hidden="true" style="display:none"><div class="next-select-menu" style="height:240px;overflow:auto"></div></div>
        <script>
        let size=84, kind='title';const popup=document.querySelector('.next-overlay-inner'),menu=document.querySelector('.next-select-menu');
        function hide(){popup.style.display='none';popup.setAttribute('aria-hidden','true')}
        function show(k){kind=k;menu.innerHTML='';popup.style.display='block';popup.setAttribute('aria-hidden','false');
          const labels=k==='title'?['测试短剧']:Array.from({length:size+6},(_,i)=>'第'+(i+1)+'集');
          for(const label of labels){const option=document.createElement('div');option.setAttribute('role','option');option.textContent=label;option.onclick=()=>{const em=document.querySelector('#'+k+' em');em.title=label;em.textContent=label;hide()};menu.append(option)}
        }
        document.querySelector('#title').onclick=()=>show('title');document.querySelector('#episode').onclick=()=>show('episode');
        document.querySelector('#title input').oninput=async e=>{const title=e.target.value;if(!title)return;const r=await fetch('/mtop.taobao.media.guang.collection.listcollections?'+new URLSearchParams({data:JSON.stringify({keyword:title})}));size=(await r.json()).size;show('title')};
        </script>`});
    });
    await page.goto('https://fixture.test/');
    await selectMatchingCollectionTitle(page, '测试短剧');
    assert.equal(queries, 1);
    await selectMatchingCollectionEpisode(page, 101);
    assert.equal(await page.locator('#episode em').getAttribute('title'),'第101集');
    await selectMatchingCollectionEpisode(page, 106);
    assert.equal(await page.locator('#episode em').getAttribute('title'),'第106集');
  } finally { await browser.close(); }
});

