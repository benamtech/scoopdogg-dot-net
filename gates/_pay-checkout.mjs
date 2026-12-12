/**
 * Pay a Stripe-hosted Checkout page with a test card, for gates that need money to have moved.
 *
 * The same steps gates/checkout-e2e.mjs learned the hard way, in one place: wait for the method
 * chooser (Checkout renders it late on a cold load), choose Card, fill it, untick "save my
 * information" (with it ticked Link demands a phone and Subscribe silently refuses), submit, and
 * wait to leave checkout.stripe.com.
 */
export async function payCheckout(url, opts = {}) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return await payOnPage(page, opts);
  } finally {
    await browser.close();
  }
}

/**
 * Pay the Checkout already open in `page`. Use this when the page carries something the return
 * trip needs — a preview's protection header on its context — or Stripe's redirect back lands on
 * a sign-in wall and the URL never matches.
 */
export async function payOnPage(page, { card = '4242424242424242', name = 'Gate Customer', zip = '93001', email = 'gate-customer@example.com', leaveTo = /^(?!https:\/\/checkout\.stripe\.com)/, screenshot = null } = {}) {
    // TWO LAYOUTS. Until late 2026 hosted Checkout drew its card form in the page (#cardNumber ...). Measured
    // 2026-12-12 (lead mesa, test-mode gift session): it now renders Stripe's Payment Element inside an iframe
    // (js.stripe.com/v3/elements-inner-...): an email box first, a "Card" accordion item, then
    // #payment-numberInput / -expiryInput / -cvcInput / -nameInput / -postalCodeInput, a Link opt-in box and
    // #payment-form-submit-button, all inside that frame. Wait for whichever appears, then drive that one.
    const oldForm = page.locator('#cardNumber').or(page.getByTestId('card-accordion-item')).first();
    const elementFrame = () => page.frames().find((f) => /js\.stripe\.com\/v3\/elements-inner-/.test(f.url())
      && !/payment-api|ach-bank|universal-link/.test(f.url()));
    let frame = null;
    for (let i = 0; i < 90 && !frame; i++) {
      if (await oldForm.isVisible().catch(() => false)) break;
      const f = elementFrame();
      if (f && await f.locator('#linkAuthentication-emailInput, #payment-numberInput').first().isVisible().catch(() => false)) frame = f;
      else await page.waitForTimeout(500);
    }
    try {
      if (frame) {
        const emailBox = frame.locator('#linkAuthentication-emailInput');
        if (await emailBox.isVisible().catch(() => false) && !(await emailBox.inputValue().catch(() => ''))) await emailBox.fill(email);
        for (let i = 0; i < 3 && !(await frame.locator('#payment-numberInput').isVisible().catch(() => false)); i++) {
          await frame.getByText('Card', { exact: true }).first().click({ timeout: 5000 }).catch(() => {});
          await frame.locator('#payment-numberInput').waitFor({ timeout: 5000 }).catch(() => {});
        }
        await frame.locator('#payment-numberInput').fill(card);
        await frame.locator('#payment-expiryInput').fill('12 / 34');
        await frame.locator('#payment-cvcInput').fill('123');
        const nameField = frame.locator('#payment-nameInput');
        if (await nameField.isVisible().catch(() => false)) await nameField.fill(name);
        const zipField = frame.locator('#payment-postalCodeInput');
        if (await zipField.isVisible().catch(() => false)) await zipField.fill(zip);
        const linkOptIn = frame.locator('#payment-linkOptInInput');
        if (await linkOptIn.isChecked().catch(() => false)) await linkOptIn.uncheck({ force: true }).catch(() => {});
        // The visible Pay button may be the page's own or the frame's; click whichever is visible.
        const candidates = [page.getByTestId('hosted-payment-submit-button'), page.locator('button[type=submit]:visible'),
          frame.locator('#payment-form-submit-button:visible'), frame.locator('button[type=submit]:visible')];
        let clicked = false;
        for (const c of candidates) {
          if (await c.first().isVisible().catch(() => false)) { await c.first().click({ timeout: 15000 }); clicked = true; break; }
        }
        if (!clicked) await frame.locator('#payment-form-submit-button').click({ force: true, timeout: 15000 });
        await page.waitForURL(leaveTo, { timeout: 60000 });
        return page.url();
      }
      // The older in-page form. SELECT CARD, AND CHECK IT TOOK (measured 2026-09-30): clicking the item or forcing its
      // radio opens the card form; a single click sometimes lands before the page is interactive, so retry.
      for (let i = 0; i < 3; i++) {
        if (await page.locator('#cardNumber').isVisible().catch(() => false)) break;
        await page.getByTestId('card-accordion-item').click({ timeout: 5000 }).catch(() => {});
        if (await page.locator('#cardNumber').waitFor({ timeout: 5000 }).then(() => true, () => false)) break;
        await page.locator('#payment-method-accordion-item-title-card').click({ force: true, timeout: 5000 }).catch(() => {});
        // The force-click can collapse the accordion again; wait for the form it was meant to open
        // before the loop's next iteration clicks the item a second time (M6).
        if (await page.locator('#cardNumber').waitFor({ timeout: 5000 }).then(() => true, () => false)) break;
      }
      await page.locator('#cardNumber').waitFor({ timeout: 30000 });
    } catch (e) {
      if (screenshot) await page.screenshot({ path: screenshot, fullPage: true }).catch(() => {});
      throw e;
    }
    await page.locator('#cardNumber').fill(card);
    await page.locator('#cardExpiry').fill('12 / 34');
    await page.locator('#cardCvc').fill('123');
    await page.locator('#billingName').fill(name);
    const zipField = page.locator('#billingPostalCode');
    if (await zipField.count()) await zipField.fill(zip);
    const saveInfo = page.locator('#enableStripePass');
    if (await saveInfo.count().catch(() => 0)) await saveInfo.uncheck({ timeout: 5000 }).catch(() => {});
    const phone = page.locator('#phoneNumber');
    if (await phone.isVisible().catch(() => false)) await phone.fill('8055550123').catch(() => {});
    await page.locator('button[type=submit]').click();
    await page.waitForURL(leaveTo, { timeout: 60000 });
    return page.url();
}

