import assert from 'node:assert/strict';

const callback = '[data-instant-callback-source="quote-inline-callback"]';
const contact = callback + ' [name="contact"]';
const full = '#lead-form';
const scenarios = [
  { path: '/devis-assurance-immeuble', width: 320, mode: 'tel', value: '0100000000', intent: 'copropriete', source: '/assurance-immeuble-syndic-benevole', profile: 'syndic-benevole', need: 'copropriete', property: 'copropriete' },
  { path: '/devis-assurance-immeuble', width: 1280, mode: 'email', value: 'mode-main@example.invalid', intent: 'sci', source: '/assurance-sci', profile: 'sci', need: 'multirisque-immeuble', property: 'immeuble-locatif', submitFull: true },
  { path: '/devis-pno-cno', width: 390, mode: 'tel', finalMode: 'email', value: '0100000000', intent: 'pno', source: '/assurance-pno', profile: 'bailleur', need: 'pno', property: 'logement-loue' },
  { path: '/devis-pno-cno', width: 1280, mode: 'email', value: 'mode-cno@example.invalid', intent: 'cno', source: '/assurance-cno', profile: 'bailleur', need: 'cno', property: 'lot-copropriete' },
  { path: '/devis-assurance-immeuble-en-ligne', width: 1280, mode: 'tel', value: '0100000000', intent: 'copropriete', source: '/assurance-parties-communes', profile: 'conseil-syndical', need: 'copropriete', property: 'copropriete', submitFull: true },
  { path: '/devis-assurance-immeuble-en-ligne', width: 320, mode: 'email', value: 'mode-online@example.invalid', intent: 'garages', source: '/assurance-garages-parkings', profile: 'bailleur', need: 'multirisque-immeuble', property: 'parking' }
];

export async function checkQuoteContactModes(browser, origin, fixture, key) {
  assert.equal(new URL(origin).hostname, '127.0.0.1', 'Contact mode checks require an isolated preview');
  const rows = [];
  for (const scenario of scenarios) {
    const page = await browser.newPage();
    const submissions = [];
    const errors = [];
    try {
      await page.setViewport({ width: scenario.width, height: 844, isMobile: scenario.width < 600, hasTouch: scenario.width < 600 });
      await page.evaluateOnNewDocument(testKey => {
        new MutationObserver(() => document.querySelectorAll('.cf-turnstile[data-sitekey]').forEach(widget => { widget.dataset.sitekey = testKey; })).observe(document, { childList: true, subtree: true });
        window.__localContactModeEvents = [];
        for (const type of ['input', 'change']) document.addEventListener(type, event => {
          if (event.target.matches?.('[data-instant-callback-source="quote-inline-callback"] [name="contact"], [data-instant-callback-source="quote-inline-callback"] [name="consent"], #lead-form input, #lead-form select')) {
            window.__localContactModeEvents.push({ type, name: event.target.name, trusted: event.isTrusted });
          }
        }, { capture: true });
      }, key);
      page.on('pageerror', error => errors.push(error.message));
      await page.setRequestInterception(true);
      page.on('request', async request => {
        const url = new URL(request.url());
        if (url.hostname === 'challenges.cloudflare.com' && url.pathname === '/turnstile/v0/api.js') {
          void request.respond({ status: 200, contentType: 'application/javascript', body: fixture });
        } else if (url.pathname.startsWith('/api/')) {
          assert.equal(url.origin, origin, 'Every API request stays in the isolated preview');
          if (url.pathname === '/api/leads') submissions.push(JSON.parse(request.postData() || await request.fetchPostData()));
          void request.respond({ status: 200, contentType: 'application/json', body: '{"success":true,"reference":"LOCAL-CONTACT-MODE-FIXTURE"}' });
        } else if (url.origin === origin) void request.continue();
        else void request.abort('blockedbyclient');
      });
      const initial = new URL(origin + scenario.path + '?' + new URLSearchParams({ intent: scenario.intent, source_path: scenario.source }));
      assert.equal((await page.goto(initial.href, { waitUntil: 'networkidle0' })).status(), 200);
      await page.waitForSelector(callback + '[data-bound="1"]');
      await page.waitForFunction(() => document.querySelector('[data-diagnostic]')?.dataset.route);
      assert.equal(await page.$$eval(callback + ' [data-contact-modes]', groups => groups.length), 1);
      assert.deepEqual(await page.$$eval(callback + ' [data-contact-mode]', buttons => buttons.map(button => ({ mode: button.dataset.contactMode, type: button.type }))), [{ mode: 'tel', type: 'button' }, { mode: 'email', type: 'button' }]);
      const firstScreen = await page.evaluate(selectors => selectors.map(selector => {
        const box = document.querySelector(selector).getBoundingClientRect();
        return { selector, top: box.top, bottom: box.bottom, left: box.left, right: box.right, height: box.height, viewport: { width: innerWidth, height: innerHeight } };
      }), [callback + ' [data-contact-modes]', contact, callback + ' button[type="submit"]']);
      if (scenario.width < 600) for (const box of firstScreen) assert.ok(box.height > 0 && box.top >= 0 && box.bottom <= box.viewport.height && box.left >= 0 && box.right <= box.viewport.width, `The mode controls and callback remain visible on the first mobile screen: ${JSON.stringify(box)}`);
      const focus = async selector => {
        await page.$eval(selector, element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
        await page.focus(selector);
        assert.equal(await page.$eval(selector, element => document.activeElement === element), true, 'A real keyboard action targets the intended control');
      };
      const refusal = '[data-analytics-choice="denied"]';
      if (await page.$(refusal) && await page.$eval(refusal, element => element.checkVisibility())) {
        await focus(refusal); await page.keyboard.press('Enter');
      }
      const insurance = () => page.$eval(full, form => ({ profile: form.elements.profile.value, need: form.elements.need.value, property: form.elements.property_type.value }));
      const expectedInsurance = { profile: scenario.profile, need: scenario.need, property: scenario.property };
      assert.deepEqual(await insurance(), expectedInsurance);
      const state = () => page.evaluate(() => {
        const form = document.querySelector('[data-instant-callback-source="quote-inline-callback"]');
        const fullForm = document.querySelector('#lead-form');
        return { value: form.elements.contact.value, consent: form.elements.consent.checked,
          received: form.dataset.received || '', disabled: form.querySelector('button[type="submit"]').disabled,
          status: form.querySelector('[data-instant-callback-status]').textContent,
          full: Object.fromEntries(['profile', 'need', 'property_type', 'phone', 'email'].map(name => [name, fullForm.elements[name].value])),
          fullConsent: fullForm.elements.consent.checked,
          diagnostic: document.querySelector('[data-diagnostic-option][data-step="profile"].is-active')?.dataset.value };
      });
      const assertMode = async mode => {
        const field = await page.$eval(contact, input => ({ inputMode: input.inputMode, autocomplete: input.autocomplete, placeholder: input.placeholder, type: input.type }));
        assert.equal(field.inputMode, mode);
        assert.equal(field.autocomplete, mode);
        assert.equal(field.type, 'text', 'The optional hint does not constrain the accepted contact type');
        if (mode === 'email') assert.match(field.placeholder, /^[^\s@]+@[^\s@]+\.[^\s@]+$/);
        else assert.ok(field.placeholder.replace(/\D/g, '').length >= 9);
        assert.deepEqual(await page.$$eval(callback + ' [data-contact-mode]', buttons => buttons.map(button => ({ mode: button.dataset.contactMode, pressed: button.getAttribute('aria-pressed'), active: button.classList.contains('is-active') }))), ['tel', 'email'].map(value => ({ mode: value, pressed: String(value === mode), active: value === mode })));
      };
      await assertMode('tel');
      const label = await page.$eval(contact, field => field.closest('label').textContent.trim());
      const replace = async (selector, value) => {
        await focus(selector);
        await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control');
        await page.keyboard.type(value);
        assert.equal(await page.$eval(selector, field => field.value), value, 'The intended contact value was actually entered');
      };
      const chooseMode = async (mode, keyName = 'Enter', alreadyFocused = false) => {
        const selector = callback + ` [data-contact-mode="${mode}"]`;
        if (!alreadyFocused) await focus(selector);
        assert.equal(await page.$eval(selector, button => document.activeElement === button), true);
        // A genuine change event from leaving an edited input occurs before
        // this snapshot; activating a hint must add no further input/change.
        const before = await state();
        const events = await page.evaluate(() => window.__localContactModeEvents.length);
        const count = submissions.length;
        await page.keyboard.press(keyName);
        await assertMode(mode);
        assert.equal(await page.$eval(contact, field => document.activeElement === field), true, 'Choosing the hint focuses the contact field');
        assert.deepEqual(await state(), before, 'A hint preserves contact, consents, insurance and any confirmed receipt');
        assert.equal(await page.evaluate(() => window.__localContactModeEvents.length), events, 'Choosing a mode emits no input or change event');
        assert.equal(await page.$eval(contact, field => field.closest('label').textContent.trim()), label);
        assert.equal(submissions.length, count, 'Choosing a contact hint never sends a request');
      };
      await replace(contact, scenario.value);
      await focus(callback + ' [name="consent"]'); await page.keyboard.press('Space');
      assert.equal(await page.$eval(callback + ' [name="consent"]', field => field.checked), true);
      await focus(callback + ' [data-contact-mode="tel"]'); await page.keyboard.press('Tab');
      assert.equal(await page.$eval(callback + ' [data-contact-mode="email"]', button => document.activeElement === button), true, 'Tab reaches the second optional mode');
      await chooseMode('email', 'Enter', true);
      await chooseMode('tel', 'Space');
      await chooseMode(scenario.finalMode || scenario.mode);
      await page.waitForFunction(() => window.__localTurnstileFixture?.rendered > 0);
      await page.evaluate(() => window.__localTurnstileFixture.release());
      await focus(callback + ' button[type="submit"]'); await page.keyboard.press('Enter');
      await page.waitForFunction(selector => document.querySelector(selector)?.dataset.received === '1' && document.querySelector(selector)?.dataset.submitting === '0', {}, callback);
      assert.equal(submissions.length, 1);
      const expectedContact = { phone: scenario.mode === 'tel' ? scenario.value : '', email: scenario.mode === 'email' ? scenario.value : '' };
      const verifyPayload = payload => {
        assert.deepEqual({ phone: payload.phone, email: payload.email }, expectedContact, 'The actual contact value determines the submitted coordinates');
        assert.deepEqual({ profile: payload.profile, need: payload.need, property: payload.property_type }, expectedInsurance);
        assert.equal(payload.intent, scenario.intent);
        assert.equal(payload.source_path, scenario.source);
        assert.equal(payload.utm.source_path, scenario.source);
        assert.equal(payload.consent, true);
        assert.match(payload.turnstile_token, /^local-turnstile-fixture-widget-/);
      };
      verifyPayload(submissions[0]);
      assert.equal(submissions[0].submission_mode, 'express-callback');
      assert.equal(submissions[0].source, 'quote-inline-callback');
      const received = await state();
      assert.equal(received.received, '1'); assert.equal(received.disabled, true);
      assert.ok(received.status.includes('LOCAL-CONTACT-MODE-FIXTURE'));
      await chooseMode('email', 'Space'); await chooseMode('tel');
      assert.deepEqual(await state(), received, 'Mode changes preserve the confirmed reference and disabled submit');
      assert.equal(submissions.length, 1);
      const completeLink = '.page-hero .hero-actions a[href="#lead-form"]';
      await focus(completeLink); await page.keyboard.press('Enter');
      assert.deepEqual(await page.$eval(full, form => ({ phone: form.elements.phone.value, email: form.elements.email.value })), expectedContact, 'The handoff keeps the actual contact after mode changes');
      assert.deepEqual(await insurance(), expectedInsurance);
      assert.equal(await page.$eval(full + ' [name="consent"]', field => field.checked), false, 'The callback consent remains separate from the complete form');
      assert.equal(await page.$eval(callback + ' [name="consent"]', field => field.checked), true);
      assert.equal(submissions.length, 1);
      if (scenario.submitFull) {
        for (const [name, value] of Object.entries({ name: 'Local contact mode fixture', city: 'Paris' })) await replace(full + ` [name="${name}"]`, value);
        if (scenario.mode === 'email') await replace(full + ' [name="phone"]', '0100000000');
        await focus(full + ' [name="consent"]'); await page.keyboard.press('Space');
        await page.waitForFunction(() => window.__localTurnstileFixture?.rendered > 1);
        await page.evaluate(() => window.__localTurnstileFixture.release());
        await page.$eval(full, form => form.requestSubmit());
        await page.waitForFunction(() => document.querySelector('#lead-form')?.dataset.received === '1' && document.querySelector('#lead-form')?.dataset.submitting === '0');
        assert.equal(submissions.length, 2);
        const payload = submissions[1];
        assert.equal(payload.phone, '0100000000');
        assert.equal(payload.email, expectedContact.email);
        assert.equal(payload.profile, scenario.profile);
        assert.equal(payload.intent, scenario.intent);
        assert.equal(payload.source_path, scenario.source);
        assert.equal(payload.consent, true);
      }
      assert.equal(new URL(page.url()).pathname, initial.pathname);
      assert.equal(new URL(page.url()).search, initial.search);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      assert.deepEqual(errors, []);
      rows.push({ path: scenario.path, width: scenario.width, contact_type: scenario.mode, submitted_with_hint: scenario.finalMode || scenario.mode, first_screen: firstScreen, keyboard_parameters_verified: true, mode_input_change_events: 0, confirmed_receipt_preserved: true, independent_handoff_consents: true, full_form_submitted: Boolean(scenario.submitFull), local_submissions: submissions.length, production_submissions: 0, passed: true });
    } catch (error) {
      throw new Error(`${scenario.path} ${scenario.width}px ${scenario.mode}: ${error.message}`, { cause: error });
    } finally { await page.close(); }
  }
  return rows;
}
