const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const path = require('node:path');
const { test, before, after } = require('node:test');
const { chromium } = require('playwright');

let server;
let browser;
let origin;

before(async () => {
  const root = path.resolve(__dirname, '..');
  server = createServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const file = pathname === '/' ? 'index.html' : pathname.slice(1);
    if (!['index.html','service-worker.js','manifest.webmanifest','icon-32x32.png','icon-192x192.png','icon-512x512.png'].includes(file)) {
      response.writeHead(404).end();
      return;
    }
    const type = file.endsWith('.html') ? 'text/html' : file.endsWith('.js') ? 'application/javascript' : file.endsWith('.png') ? 'image/png' : 'application/manifest+json';
    response.writeHead(200, {'Content-Type':type});
    response.end(await readFile(path.join(root, file)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({headless:true, executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH});
});

after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise(resolve => server.close(resolve));
});

function card(id) {
  return {id, front:id, back:`answer ${id}`, flair:'🎓', stage:0, dueAt:0, updatedAt:Date.now()};
}

async function setup(t, legacy = false, serviceWorkers = 'block') {
  const context = await browser.newContext({serviceWorkers});
  t.after(() => context.close());
  await context.addInitScript(() => localStorage.setItem('notifOnboarding.v1', JSON.stringify({completed:true})));
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const databases = new Map();
  const uploads = [];
  await context.route('https://identitytoolkit.googleapis.com/**', async route => {
    const body = route.request().postDataJSON();
    const uid = body.email.split('@')[0];
    if (body.password === 'wrong') {
      await route.fulfill({status:400,json:{error:{message:'INVALID_PASSWORD'}}});
    } else {
      await route.fulfill({json:{localId:uid,idToken:`token-${uid}`,refreshToken:`refresh-${uid}`,expiresIn:3600}});
    }
  });
  await context.route('https://securetoken.googleapis.com/**', route => {
    const token = new URLSearchParams(route.request().postData()).get('refresh_token');
    const uid = token.slice('refresh-'.length);
    return route.fulfill({json:{user_id:uid,id_token:`token-${uid}`,refresh_token:token,expires_in:3600}});
  });
  await context.route(/https:\/\/.*\.firebaseio\.com\//, route => {
    const url = new URL(route.request().url());
    const uid = url.searchParams.get('auth').slice('token-'.length);
    const key = `${url.hostname}:${uid}`;
    if (route.request().method() === 'PUT') {
      const payload = route.request().postDataJSON();
      uploads.push({key, payload});
      databases.set(key, payload);
    }
    const payload = databases.get(key) || {schemaVersion:2,cards:[card(`cloud-${uid}`)],deletedCardIds:{}};
    return route.fulfill({json:payload,headers:{etag:'"test-version"','access-control-expose-headers':'etag'}});
  });
  if (legacy) {
    await page.route(`${origin}/`, route => route.fulfill({contentType:'text/html',body:'<html></html>'}));
    await page.goto(origin);
    await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('vokabeln-sync-db', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('settings');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('settings', 'readwrite');
        tx.objectStore('settings').put({cards:[{id:'legacy',front:'legacy',back:'old',updatedAt:1}],revision:1},'localSnapshot.v1');
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    });
    await page.unroute(`${origin}/`);
  }
  await page.goto(origin);
  await page.waitForFunction(() => !document.getElementById('btnAdd').disabled);
  return {page, context, databases, uploads};
}

async function stored(page, key) {
  return page.evaluate(async key => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('vokabeln-sync-db');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const value = await new Promise((resolve, reject) => {
      const request = db.transaction('settings').objectStore('settings').get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return value;
  }, key);
}

async function activeCards(page) {
  return (await activeSnapshotCards(page)).map(card => card.front).sort();
}

async function activeSnapshotCards(page) {
  const profile = await stored(page, 'activeProfile.v1');
  const snapshot = await stored(page, ['profileSnapshot.v1',profile.id]);
  return snapshot?.cards || [];
}

async function expectCards(page, expected) {
  const deadline = Date.now() + 5000;
  let actual;
  do {
    actual = await activeCards(page);
    if (JSON.stringify(actual) === JSON.stringify([...expected].sort())) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  assert.deepEqual(actual, [...expected].sort());
}

async function add(page, front, back = `answer ${front}`) {
  await page.click('#tabList');
  await page.fill('#addFront', front);
  await page.fill('#addBack', back);
  await page.click('#btnAdd');
  await page.waitForFunction(() => document.getElementById('addFront').value === '');
}

async function connect(page, uid, database = 'one') {
  await page.click('#tabSettings');
  await page.click('#btnOpenFirebaseDialog');
  await page.fill('#firebaseDatabaseUrl', `https://${database}.firebaseio.com`);
  await page.fill('#firebaseApiKey', 'key');
  await page.fill('#firebaseEmail', `${uid}@test.invalid`);
  await page.fill('#firebasePassword', 'password');
  await page.click('#btnConnectFirebase');
  await page.waitForFunction(() => document.getElementById('confirmDialog').open || !document.getElementById('firebaseDialog').open);
  if (await page.locator('#confirmDialog').evaluate(dialog => dialog.open)) await page.click('#btnConfirmCancel');
  await page.locator('#firebaseDialog').waitFor({state:'hidden'});
  await page.waitForFunction(() => !history.state?.__vokabelnDialogDepth);
}

test('real UI separates device, accounts and databases across switching and reload', {timeout:60000}, async t => {
  const {page, uploads} = await setup(t);
  await add(page, 'Gerätekarte', 'device');
  await expectCards(page, ['Gerätekarte']);
  await connect(page, 'A');
  await expectCards(page, ['cloud-A']);
  await add(page, 'Privatgeheimnis', 'confidential translation');
  await connect(page, 'B');
  await expectCards(page, ['cloud-B']);
  await connect(page, 'A');
  await expectCards(page, ['cloud-A','Privatgeheimnis']);
  await connect(page, 'A', 'two');
  await expectCards(page, ['cloud-A']);
  await page.reload();
  await expectCards(page, ['cloud-A']);
  assert.equal((await stored(page,'activeProfile.v1')).config.databaseUrl, 'https://two.firebaseio.com');
  await page.click('#tabSettings');
  await page.click('#btnDeviceProfile');
  await expectCards(page, ['Gerätekarte']);
  for (const upload of uploads) {
    assert.ok(!upload.payload.cards.some(card => card.front === 'Gerätekarte'));
    if (upload.key !== 'one.firebaseio.com:A') assert.ok(!upload.payload.cards.some(card => card.front === 'Privatgeheimnis'));
  }
});

test('migration notice appears once and old cards stay on the device', {timeout:30000}, async t => {
  const {page} = await setup(t, true);
  await page.locator('#noticeDialog').waitFor({state:'visible'});
  assert.match(await page.locator('#noticeText').textContent(), /bisherigen Karten bleiben/);
  await page.click('#btnNoticeOk');
  await expectCards(page, ['legacy']);
  await page.reload();
  await page.waitForFunction(() => !document.getElementById('btnAdd').disabled);
  assert.equal(await page.locator('#noticeDialog').evaluate(dialog => dialog.open), false);
  await connect(page, 'B');
  await expectCards(page, ['cloud-B']);
  await page.click('#btnDeviceProfile');
  await expectCards(page, ['legacy']);
});

test('real directory handles are reused after switching and restarting', {timeout:30000}, async t => {
  const {page} = await setup(t);
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getDirectoryHandle('first', {create:true});
    window.showDirectoryPicker = async () => handle;
  });
  await page.click('#tabSettings');
  await page.click('#btnPickSyncFolder');
  await page.waitForFunction(async () => {
    const db = await new Promise(resolve => { const req = indexedDB.open('vokabeln-sync-db'); req.onsuccess = () => resolve(req.result); });
    const record = await new Promise(resolve => { const req = db.transaction('settings').objectStore('settings').get('activeProfile.v1'); req.onsuccess = () => resolve(req.result); });
    db.close();
    return record?.kind === 'directory';
  });
  const original = await stored(page, 'activeProfile.v1');
  await page.click('#tabList');
  await page.fill('#addFront', 'Ordnerwort');
  await page.fill('#addBack', 'directory translation');
  const image = await attachImage(page, '#addFrontImage', 'green');
  await page.click('#btnAdd');
  await page.waitForFunction(async image => {
    try {
      const root = await navigator.storage.getDirectory();
      const directory = await root.getDirectoryHandle('first');
      const handle = await directory.getFileHandle('vokabeln-datenbank.json');
      const payload = JSON.parse(await (await handle.getFile()).text());
      return payload.schemaVersion === 3 && payload.cards[0]?.frontImage === image;
    } catch {
      return false;
    }
  }, image, {polling:100});
  await page.click('#tabSettings');
  await page.click('#btnDeviceProfile');
  await expectCards(page, []);
  await page.click('#btnPickSyncFolder');
  await expectCards(page, ['Ordnerwort']);
  assert.equal((await stored(page,'activeProfile.v1')).id, original.id);
  await page.reload();
  await expectCards(page, ['Ordnerwort']);
  assert.equal((await stored(page,'activeProfile.v1')).id, original.id);
  assert.equal((await activeSnapshotCards(page))[0].frontImage, image);
});

async function attachImage(page, picker, color, size = 40) {
  const encoded = await page.evaluate(({color, size}) => {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, size, size);
    return canvas.toDataURL('image/png').split(',')[1];
  }, {color, size});
  const previous = await page.locator(`${picker} img`).getAttribute('src');
  await page.locator(`${picker} input`).setInputFiles({
    name:'figure.png', mimeType:'image/png', buffer:Buffer.from(encoded, 'base64')
  });
  await page.waitForFunction(({picker, previous}) => {
    const image = document.querySelector(`${picker} img`);
    return image.getAttribute('src') !== previous && image.complete && image.naturalWidth > 0;
  }, {picker, previous});
  return page.locator(`${picker} img`).getAttribute('src');
}

async function abortNextSnapshot(page) {
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (Array.isArray(key) && key[0] === 'profileSnapshot.v1') {
        IDBObjectStore.prototype.put = put;
        this.transaction.abort();
        return;
      }
      return put.call(this, value, key);
    };
  });
}

test('a visual example can be added, replaced and removed from an existing card', {timeout:30000}, async t => {
  const {page} = await setup(t);
  await page.setViewportSize({width:375, height:667});
  await add(page, 'Baum', 'tree');
  await page.click('#tabStudy');
  await page.click('#btnEdit');
  const oldImage = await attachImage(page, '#editFrontImage', 'green');
  const replacement = await attachImage(page, '#editFrontImage', 'blue', 1500);
  assert.notEqual(replacement, oldImage);
  assert.equal(await page.locator('#editFrontImage img').evaluate(image => image.naturalWidth), 1200);
  await page.locator('#editFrontImage input').setInputFiles({
    name:'figure.svg', mimeType:'image/svg+xml', buffer:Buffer.from('<svg></svg>')
  });
  await page.waitForFunction(() => document.querySelector('#editFrontImage [role=status]').textContent.includes('JPG'));
  assert.equal(await page.locator('#editFrontImage img').getAttribute('src'), replacement);
  await page.click('#btnEditSave');
  await page.locator('#editDialog').waitFor({state:'hidden'});

  const promptHasImage = await page.locator('#flashFrontImage').getAttribute('src');
  if (!promptHasImage) await page.click('#flashcard');
  const face = page.locator(promptHasImage ? '.flashFront' : '.flashBack');
  assert.equal(await face.locator('.flashImage').getAttribute('src'), replacement);
  assert.equal(await face.locator('.flashWord').textContent(), 'Baum');
  assert.ok((await face.locator('.flashImage').boundingBox()).height > 0);

  await page.click('#btnOpenAllCardsSearch');
  assert.equal(await page.locator('#allCardsList img').getAttribute('src'), replacement);
  await page.locator('#allCardsList .allCardsEdit').click();
  await page.getByRole('button', {name:'Bild der Vorderseite entfernen'}).click();
  await abortNextSnapshot(page);
  await page.click('#btnEditSave');
  await page.waitForFunction(() => document.querySelector('#noticeText').textContent.includes('noch nicht gespeichert'));
  await page.click('#btnNoticeOk');
  await page.click('#btnEditCancel');
  assert.equal(await page.locator('#allCardsList img').getAttribute('src'), replacement);
  await page.locator('#allCardsList .allCardsEdit').click();
  await page.getByRole('button', {name:'Bild der Vorderseite entfernen'}).click();
  await page.click('#btnEditSave');
  await page.locator('#editDialog').waitFor({state:'hidden'});
  assert.equal(await page.locator('#allCardsList img').count(), 0);
  await page.click('#btnAllCardsSave');
  await page.locator('#allCardsDialog').waitFor({state:'hidden'});
  const [saved] = await activeSnapshotCards(page);
  assert.equal(saved.front, 'Baum');
  assert.equal(saved.back, 'tree');
  assert.equal(saved.frontImage, undefined);
  assert.equal(saved.stage, 0);
});

test('image-only cards retry saving, work offline in reverse order and round trip in a backup', {timeout:45000}, async t => {
  const {page, context} = await setup(t, false, 'allow');
  await page.click('#tabList');
  const frontImage = await attachImage(page, '#addFrontImage', 'red');
  await page.click('#btnAdd');
  await page.waitForFunction(() => document.querySelector('#noticeText').textContent.includes('jeder Kartenseite'));
  await page.click('#btnNoticeOk');
  assert.deepEqual(await activeSnapshotCards(page), []);
  const backImage = await attachImage(page, '#addBackImage', 'blue');

  await abortNextSnapshot(page);
  await page.click('#btnAdd');
  await page.waitForFunction(() => document.querySelector('#noticeText').textContent.includes('noch nicht gespeichert'));
  assert.equal(await page.locator('#addFrontImage img').getAttribute('src'), frontImage);
  await page.click('#btnNoticeOk');
  await page.click('#btnAdd');
  await page.locator('#addFrontImage img').waitFor({state:'hidden'});
  const cards = await activeSnapshotCards(page);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].frontImage, frontImage);
  assert.equal(cards[0].backImage, backImage);

  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await context.addInitScript(() => { Math.random = () => .75; });
  await context.setOffline(true);
  await page.reload();
  await page.locator('#flashFrontImage').waitFor();
  await page.locator('#flashFrontWord').waitFor({state:'hidden'});
  assert.equal(await page.locator('#flashFrontImage').getAttribute('src'), backImage);
  await page.click('#flashcard');
  await page.locator('#flashBackImage').waitFor();
  assert.equal(await page.locator('#flashBackImage').getAttribute('src'), frontImage);
  assert.equal(await page.locator('#btnOk').isEnabled(), true);
  assert.equal(await page.locator('#btnSpeak').isHidden(), true);

  await page.click('#tabSettings');
  const download = page.waitForEvent('download');
  await page.click('#btnCreateBackup');
  const backup = await readFile(await (await download).path());
  assert.equal(JSON.parse(backup).schemaVersion, 3);
  await page.click('#btnNoticeOk');
  await page.locator('#backupImportInput').setInputFiles({
    name:'cards.json', mimeType:'application/json', buffer:backup
  });
  await page.waitForFunction(() => document.querySelector('#noticeText').textContent.includes('Backup importiert'));
  assert.deepEqual(await activeSnapshotCards(page), cards);
});

test('Firebase carries images in the active profile and clears the image draft on switch', {timeout:30000}, async t => {
  const {page, databases} = await setup(t);
  await connect(page, 'A');
  await page.click('#tabList');
  await page.fill('#addBack', 'Eiche');
  const image = await attachImage(page, '#addFrontImage', 'green');
  await page.click('#btnAdd');
  await page.waitForFunction(() => document.querySelector('#addBack').value === '');
  const key = 'one.firebaseio.com:A';
  await page.waitForResponse(response => response.request().method() === 'PUT' && response.url().includes('one.firebaseio.com'));
  assert.equal(databases.get(key).schemaVersion, 3);
  assert.equal(databases.get(key).cards.find(card => card.back === 'Eiche').frontImage, image);

  await attachImage(page, '#addFrontImage', 'yellow');
  await page.click('#tabSettings');
  await page.click('#btnDeviceProfile');
  await expectCards(page, []);
  await page.click('#tabList');
  assert.equal(await page.locator('#addFrontImage img').getAttribute('src'), null);
});

async function selectFrontWord(page, selector, word) {
  await page.locator(selector).evaluate((input, word) => {
    const start = input.value.lastIndexOf(word);
    if (start < 0) throw new Error('Word not found');
    input.focus();
    input.setSelectionRange(start, start + word.length);
  }, word);
}

test('a cloze card keeps its selected gap, answers and images after an offline restart and backup import', {timeout:45000}, async t => {
  const {page, context} = await setup(t, false, 'allow');
  await page.click('#tabList');
  await page.fill('#addFront', 'Ich warte. Ich warte!');
  await selectFrontWord(page, '#addFront', 'wart');
  await page.click('#btnAddCloze');
  await page.waitForFunction(() => document.querySelector('#noticeText').textContent.includes('ganzes Wort'));
  await page.click('#btnNoticeOk');
  await selectFrontWord(page, '#addFront', 'warte');
  await page.click('#btnAddCloze');
  assert.equal(await page.inputValue('#addFront'), 'Ich warte. Ich […]!');
  assert.equal(await page.inputValue('#addBack'), 'warte');

  const frontImage = await attachImage(page, '#addFrontImage', 'orange');
  const backImage = await attachImage(page, '#addBackImage', 'blue');
  await page.fill('#addBack', '');
  await page.click('#btnAdd');
  await page.waitForFunction(() => document.querySelector('#noticeText').textContent.includes('Lösungswort'));
  await page.click('#btnNoticeOk');
  await page.fill('#addBack', 'warte');
  await page.click('#btnAdd');
  await page.waitForFunction(() => document.querySelector('#addFront').value === '');
  assert.equal(await page.locator('#btnAddCloze').textContent(), 'Als Lücke markieren');
  const cards = await activeSnapshotCards(page);
  assert.equal(cards[0].cloze, true);

  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await context.addInitScript(() => { Math.random = () => .75; });
  await context.setOffline(true);
  await page.reload();
  await page.locator('#flashFrontImage').waitFor();
  assert.equal(await page.locator('#flashFrontWord').textContent(), 'Ich warte. Ich […]!');
  assert.equal(await page.locator('#flashFrontImage').getAttribute('src'), frontImage);
  await page.click('#flashcard');
  await page.locator('#flashBackImage').waitFor();
  assert.equal(await page.locator('#flashBackWord').textContent(), 'warte');
  assert.equal(await page.locator('#flashBackImage').getAttribute('src'), backImage);

  await page.click('#tabSettings');
  const download = page.waitForEvent('download');
  await page.click('#btnCreateBackup');
  const backup = await readFile(await (await download).path());
  assert.equal(JSON.parse(backup).schemaVersion, 4);
  await page.click('#btnNoticeOk');
  await page.click('#btnOpenAllCardsSearch');
  await page.locator('.allCardsDelete').click();
  await page.click('#btnAllCardsSave');
  await page.locator('#allCardsDialog').waitFor({state:'hidden'});
  await expectCards(page, []);
  await page.locator('#backupImportInput').setInputFiles({
    name:'cards.json', mimeType:'application/json', buffer:backup
  });
  await page.waitForFunction(() => document.querySelector('#noticeText').textContent.includes('Backup importiert'));
  assert.deepEqual(await activeSnapshotCards(page), cards);
});

test('converting and undoing a cloze card in the card list preserves its image and syncs its mode', {timeout:45000}, async t => {
  const {page, databases} = await setup(t);
  await connect(page, 'A');
  await page.click('#tabList');
  await page.fill('#addFront', 'Vögel fliegen.');
  await page.fill('#addBack', 'Bewegung');
  const image = await attachImage(page, '#addBackImage', 'purple');
  const firstUpload = page.waitForResponse(response => response.request().method() === 'PUT');
  await page.click('#btnAdd');
  await firstUpload;

  await page.click('#btnOpenAllCardsSearch');
  await page.fill('#allCardsSearch', 'Vögel');
  await page.waitForFunction(() => document.querySelectorAll('.allCardsItem:not([hidden])').length === 1);
  const row = page.locator('.allCardsItem:visible');
  await row.locator('.allCardsEdit').click();
  await selectFrontWord(page, '#editFront', 'fliegen');
  await page.click('#btnEditCloze');
  await page.click('#btnConfirmCancel');
  await page.waitForFunction(() => history.state?.__vokabelnDialogDepth === 2);
  assert.equal(await page.inputValue('#editFront'), 'Vögel fliegen.');
  assert.equal(await page.inputValue('#editBack'), 'Bewegung');

  await selectFrontWord(page, '#editFront', 'fliegen');
  await page.click('#btnEditCloze');
  await page.click('#btnConfirmOk');
  await page.waitForFunction(() => document.getElementById('editBack').value === 'fliegen');
  const clozeUpload = page.waitForResponse(response => response.request().method() === 'PUT');
  await page.click('#btnEditSave');
  await page.locator('#editDialog').waitFor({state:'hidden'});
  await clozeUpload;
  const key = 'one.firebaseio.com:A';
  const readBirdCard = () => databases.get(key).cards.find(card => card.front.startsWith('Vögel'));
  assert.equal(databases.get(key).schemaVersion, 4);
  assert.equal(readBirdCard().front, 'Vögel […].');
  assert.equal(readBirdCard().back, 'fliegen');
  assert.equal(readBirdCard().cloze, true);
  assert.equal(readBirdCard().backImage, image);

  await page.click('#btnAllCardsSave');
  await page.locator('#allCardsDialog').waitFor({state:'hidden'});
  await page.waitForFunction(() => !history.state?.__vokabelnDialogDepth);
  await page.click('#btnOpenAllCardsSearch');
  await page.fill('#allCardsSearch', 'Vögel');
  await page.waitForFunction(() => document.querySelectorAll('.allCardsItem:not([hidden])').length === 1);
  await row.locator('.allCardsEdit').click();
  assert.equal(await page.locator('#btnEditCloze').textContent(), 'Lücke aufheben');
  await page.click('#btnEditCloze');
  assert.equal(await page.inputValue('#editFront'), 'Vögel fliegen.');
  assert.equal(await page.inputValue('#editBack'), 'fliegen');
  const undoUpload = page.waitForResponse(response => response.request().method() === 'PUT' &&
    response.request().postDataJSON().schemaVersion === 3);
  await page.click('#btnEditSave');
  await page.locator('#editDialog').waitFor({state:'hidden'});
  await undoUpload;
  assert.equal(readBirdCard().cloze, undefined);
  assert.equal(readBirdCard().backImage, image);
});
