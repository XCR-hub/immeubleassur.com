import assert from 'node:assert/strict';

const benevole = '/assurance-immeuble-syndic-benevole';
const conseil = '/assurance-parties-communes';
const professional = '/assurance-immeuble-syndic-professionnel';
const scenarios = [
  { id: 'benevole-main-urgency', source: benevole, initial: 'syndic-benevole', width: 320, urgency: 'prix' },
  { id: 'conseil-online-urgency', source: conseil, initial: 'conseil-syndical', width: 390, page: '/devis-assurance-immeuble-en-ligne', urgency: 'creation' },
  { id: 'benevole-pno-to-professional', source: benevole, initial: 'syndic-benevole', width: 1280, page: '/devis-pno-cno', choice: 'syndic-professionnel', urgency: 'prix' },
  { id: 'conseil-main-to-sci', source: conseil, initial: 'conseil-syndical', width: 1280, choice: 'sci', property: 'immeuble-locatif', urgency: 'creation' },
  { id: 'professional-main-to-benevole', source: professional, initial: 'syndic-professionnel', width: 390, choice: 'syndic-benevole', urgency: 'prix', editFullRole: true },
  { id: 'unknown-main-to-conseil', source: '/assurance-immeuble-syndic-benevole-inconnu', initial: 'syndic-professionnel', width: 1280, choice: 'conseil-syndical', urgency: 'creation', initialCallback: true }
];

export async function checkQuoteCoproprieteRoles(browser, origin, fixture, testKey) {
  assert.equal(new URL(origin).hostname, '127.0.0.1', 'Role checks require an isolated preview');
  const rows = [];
  for (const scenario of scenarios) {
    const page = await browser.newPage();
    const submissions = [];
    const errors = [];
    const callback = '[data-instant-callback-source="quote-inline-callback"]';
    const full = '#lead-form';
    const values = profile => ({ profile, need: profile === 'sci' ? 'multirisque-immeuble' : 'copropriete', property_type: profile === 'sci' ? 'immeuble-locatif' : 'copropriete' });
    const expected = values(scenario.choice || scenario.initial);
    try {
      await page.setViewport({ width: scenario.width, height: 844, isMobile: scenario.width < 500, hasTouch: scenario.width < 500 });
      await page.evaluateOnNewDocument(key => {
        new MutationObserver(() => document.querySelectorAll('.cf-turnstile[data-sitekey]').forEach(widget => { widget.dataset.sitekey = key; })).observe(document, { childList: true, subtree: true });
      }, testKey);
      page.on('pageerror', error => errors.push(error.message));
      await page.setRequestInterception(true);
      page.on('request', async request => {
        const url = new URL(request.url());
        if (url.hostname === 'challenges.cloudflare.com' && url.pathname === '/turnstile/v0/api.js') {
          void request.respond({ status: 200, contentType: 'application/javascript', body: fixture });
        } else if (url.pathname.startsWith('/api/')) {
          assert.equal(url.origin, origin, 'Role fixtures cannot reach production APIs');
          if (url.pathname === '/api/leads') submissions.push(JSON.parse(request.postData() || await request.fetchPostData()));
          void request.respond({ status: 200, contentType: 'application/json', body: '{"success":true,"reference":"LOCAL-COPROPRIETE-ROLE-FIXTURE"}' });
        } else if (url.origin === origin) void request.continue();
        else void request.abort('blockedbyclient');
      });
      const path = scenario.page || '/devis-assurance-immeuble';
      await page.goto(origin + path + '?' + new URLSearchParams({ intent: 'copropriete', source_path: scenario.source }), { waitUntil: 'networkidle0' });
      await page.waitForFunction(() => document.querySelector('[data-diagnostic]')?.dataset.route);
      await page.waitForSelector(callback + '[data-bound="1"]');
      const focus = async selector => {
        await page.$eval(selector, element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
        await page.focus(selector);
        assert.equal(await page.$eval(selector, element => document.activeElement === element), true, 'A real keyboard action targets the intended control');
      };
      const refusal = '[data-analytics-choice="denied"]';
      if (await page.$(refusal) && await page.$eval(refusal, element => element.checkVisibility())) {
        await focus(refusal); await page.keyboard.press('Enter');
      }
      const getValues = () => page.$eval(full, form => ({ profile: form.elements.profile.value, need: form.elements.need.value, property_type: form.elements.property_type.value }));
      const selectedRole = () => page.$eval('[data-diagnostic-option][data-step="profile"].is-active', option => option.dataset.value);
      assert.deepEqual(await getValues(), values(scenario.initial), 'The arriving full form retains the source role');
      assert.equal(await selectedRole(), scenario.initial, 'The diagnostic initially agrees with the source role');
      for (const role of ['syndic-benevole', 'conseil-syndical']) assert.ok(await page.$(`[data-diagnostic-option][data-step="profile"][data-value="${role}"]`), 'Both nonprofessional roles are available');
      const replace = async (selector, value) => {
        await focus(selector);
        await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control');
        await page.keyboard.type(value);
        assert.equal(await page.$eval(selector, element => element.value), value, 'The intended value was actually entered');
      };
      const choose = async (step, value) => {
        const before = submissions.length;
        const selector = `[data-diagnostic-option][data-step="${step}"][data-value="${value}"]`;
        await focus(selector); await page.keyboard.press('Enter');
        assert.equal(await page.$eval(selector, option => option.classList.contains('is-active')), true);
        assert.equal(submissions.length, before, 'A diagnostic choice never sends a request');
      };
      const checkPayload = (payload, wanted, intent) => {
        assert.deepEqual({ profile: payload.profile, need: payload.need, property_type: payload.property_type }, wanted);
        assert.equal(payload.intent, intent);
        assert.equal(payload.source_path, scenario.source);
        assert.equal(payload.utm.source_path, scenario.source);
        assert.equal(payload.consent, true);
        assert.match(payload.turnstile_token, /^local-turnstile-fixture-widget-/);
      };
      const contact = scenario.width === 320 ? '0100000000' : 'role-fixture@example.invalid';
      const submitCallback = async (wanted, intent) => {
        const before = submissions.length;
        await replace(callback + ' [name="contact"]', contact);
        const consent = callback + ' [name="consent"]';
        if (!await page.$eval(consent, field => field.checked)) {
          await focus(consent); await page.keyboard.press('Space');
        }
        assert.equal(await page.$eval(consent, field => field.checked), true);
        await page.waitForFunction(() => window.__localTurnstileFixture?.rendered > 0);
        await page.evaluate(() => window.__localTurnstileFixture.release());
        await focus(callback + ' button[type="submit"]'); await page.keyboard.press('Enter');
        await page.waitForFunction(selector => document.querySelector(selector)?.dataset.received === '1' && document.querySelector(selector)?.dataset.submitting === '0', {}, callback);
        assert.equal(submissions.length, before + 1);
        checkPayload(submissions.at(-1), wanted, intent);
        assert.equal(submissions.at(-1).submission_mode, 'express-callback');
        assert.equal(submissions.at(-1)[contact.includes('@') ? 'email' : 'phone'], contact);
      };
      if (scenario.initialCallback) await submitCallback(values(scenario.initial), 'copropriete');
      if (scenario.choice) await choose('profile', scenario.choice);
      if (scenario.property) await choose('property', scenario.property);
      await choose('urgency', scenario.urgency);
      assert.equal(await selectedRole(), expected.profile, 'An urgency change preserves the actual profile choice');
      await submitCallback(expected, expected.profile === 'sci' ? 'sci' : 'copropriete');
      assert.equal(await page.$eval(full + ' [name="consent"]', field => field.checked), false, 'The callback consent is never copied to the full form');
      const beforeOpening = submissions.length;
      await focus('.diagnostic-cta'); await page.keyboard.press('Enter');
      assert.equal(submissions.length, beforeOpening);
      assert.deepEqual(await getValues(), expected, 'Continuing retains the selected role and insurance');
      for (const [name, value] of Object.entries({ name: 'Local copropriete role fixture', phone: '0100000000', city: 'Paris' })) await replace(full + ` [name="${name}"]`, value);
      await focus(full + ' [name="consent"]'); await page.keyboard.press('Space');
      assert.equal(await page.$eval(full + ' [name="consent"]', field => field.checked), true);
      await page.waitForFunction(() => window.__localTurnstileFixture?.rendered > 1);
      await page.evaluate(() => window.__localTurnstileFixture.release());
      const submitFull = async (wanted, intent) => {
        const before = submissions.length;
        await page.$eval(full, form => form.requestSubmit());
        await page.waitForFunction(() => document.querySelector('#lead-form')?.dataset.received === '1' && document.querySelector('#lead-form')?.dataset.submitting === '0');
        assert.equal(submissions.length, before + 1);
        checkPayload(submissions.at(-1), wanted, intent);
        assert.equal(submissions.at(-1).name, 'Local copropriete role fixture');
        assert.equal(submissions.at(-1).city, 'Paris');
      };
      await submitFull(expected, expected.profile === 'sci' ? 'sci' : 'copropriete');
      if (scenario.editFullRole) {
        // A subsequent native select edit must classify a volunteer's request
        // correctly even when the visitor leaves the general building need.
        const select = async (name, value) => {
          const selector = full + ` [name="${name}"]`;
          const index = await page.$eval(selector, (field, target) => [...field.options].findIndex(option => option.value === target), value);
          assert.ok(index >= 0);
          await focus(selector); await page.keyboard.press('Home');
          for (let position = 0; position < index; position++) await page.keyboard.press('ArrowDown');
          await page.keyboard.press('Tab');
          assert.equal(await page.$eval(selector, field => field.value), value);
        };
        await select('need', 'multirisque-immeuble');
        await select('property_type', 'immeuble-locatif');
        await select('profile', 'syndic-professionnel');
        await select('profile', 'syndic-benevole');
        assert.notEqual(await page.$eval(full, form => form.dataset.received), '1', 'An actual profile edit permits a fresh request');
        assert.equal(await page.$eval(full, form => form.dataset.intent), 'copropriete', 'The native volunteer profile edit reclassifies the request');
        await submitFull({ profile: 'syndic-benevole', need: 'multirisque-immeuble', property_type: 'immeuble-locatif' }, 'copropriete');
      }
      assert.deepEqual(errors, []);
      assert.equal(new URL(page.url()).pathname, path, 'Both forms retain their original quote document');
      assert.equal(new URL(page.url()).searchParams.get('source_path'), scenario.source);
      rows.push({ id: scenario.id, path, width: scenario.width, source_path: scenario.source, initial_profile: scenario.initial, selected_profile: expected.profile, urgency_preserves_role: true, native_role_edit_verified: Boolean(scenario.editFullRole), initial_callback_verified: Boolean(scenario.initialCallback), local_submissions: submissions.length, production_submissions: 0, passed: true });
    } catch (error) {
      throw new Error(`${scenario.id}: ${error.message}`, { cause: error });
    } finally { await page.close(); }
  }
  return rows;
}
