import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { chromium } from 'playwright';

const BOOMLIFY_URL = 'https://boomlify.com';
const TRADEIFY_SIGNUP_URL = 'https://app-f.tradeify.co/auth/sign-up';
const RESULTS_FILE = path.resolve(process.cwd(), 'results.txt');
const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const USERNAME_PREFIX = 'Habib';
const START_USERNAME_NUM = 10;

// Example addresses present in Boomlify's homepage copy/FAQ.
const EXAMPLE_DOMAINS = new Set([
  'example.com',
  'tempmail.org',
  'mailbox.com',
  'yourdomain.com',
]);

const config = {
  password: process.env.PASSWORD || 'ChangeMe!12345',
  headless: process.env.HEADLESS === 'true',
  manualWaitMs: Number(process.env.MANUAL_WAIT_MS || 120000),
};

/**
 * Ask the user a question in the terminal only when a fallback is needed.
 */
async function promptUser(message) {
  const rl = readline.createInterface({ input, output });
  try {
    const answer = await rl.question(message);
    return answer.trim();
  } finally {
    rl.close();
  }
}

/**
 * Load previously used emails and the next available HabibXX number from results.txt.
 */
async function loadStateFromResults() {
  try {
    const content = await fs.readFile(RESULTS_FILE, 'utf8');
    const emails = content.match(EMAIL_REGEX) || [];
    const usedEmails = new Set(emails.map((e) => e.toLowerCase()));

    let maxNum = START_USERNAME_NUM - 1;
    for (const match of content.matchAll(/Username:\s*Habib(\d+)/gi)) {
      const num = Number(match[1]);
      if (num > maxNum) maxNum = num;
    }

    return { usedEmails, nextUsernameNum: maxNum + 1 };
  } catch {
    return { usedEmails: new Set(), nextUsernameNum: START_USERNAME_NUM };
  }
}

/**
 * Append a clean single-line run result to results.txt.
 */
async function saveResult({ email, username = '', status, note = '' }) {
  const timestamp = new Date().toISOString();
  const safeEmail = email || 'N/A';
  const cleanNote = note
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  const userPart = username ? ` | Username: ${username}` : '';
  const notePart = cleanNote ? ` | Note: ${cleanNote}` : '';
  const line = `[${timestamp}] ${status} | Email: ${safeEmail} | Password: ${config.password}${userPart}${notePart}\n`;
  await fs.appendFile(RESULTS_FILE, line, 'utf8');
  console.log(`Saved result to ${RESULTS_FILE}: ${status}`);
}

/**
 * Extract all email-like strings from the visible page text.
 */
async function extractPageEmails(page) {
  const text = await page.locator('body').innerText().catch(() => '');
  return text.match(EMAIL_REGEX) || [];
}

/**
 * Return true if the email is a real generated address (not an example or already used).
 */
function isFreshRealEmail(email, ignoredSet) {
  const lower = email.toLowerCase();
  const domain = lower.split('@')[1] || '';
  if (EXAMPLE_DOMAINS.has(domain)) return false;
  if (ignoredSet.has(lower)) return false;
  return true;
}

/**
 * Open Boomlify, click Create to generate a brand-new temporary email, and return it.
 */
async function obtainBoomlifyEmail(boomlifyPage, usedEmails) {
  console.log(`Opening ${BOOMLIFY_URL}...`);
  await boomlifyPage.goto(BOOMLIFY_URL, { waitUntil: 'domcontentloaded' });
  await boomlifyPage.waitForTimeout(2500);

  const preExisting = new Set((await extractPageEmails(boomlifyPage)).map((e) => e.toLowerCase()));
  const ignored = new Set([...preExisting, ...usedEmails]);

  const createButton = boomlifyPage.getByRole('button', { name: /^Create$/i }).first();
  if (await createButton.isVisible({ timeout: 5000 }).catch(() => false)) {
    console.log('Clicking Create on Boomlify to generate a fresh temporary email...');
    await createButton.click();

    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const candidates = await extractPageEmails(boomlifyPage);
      const fresh = candidates.find((email) => isFreshRealEmail(email, ignored));
      if (fresh) return fresh;
      await boomlifyPage.waitForTimeout(750);
    }
  }

  const manualEmail = await promptUser(
    '\n[ACTION REQUIRED] Could not auto-detect a newly generated Boomlify email.\n' +
    'Please click Create in the Boomlify tab and paste the generated email here: '
  );
  if (!manualEmail.match(EMAIL_REGEX) || !isFreshRealEmail(manualEmail, usedEmails)) {
    throw new Error(`Invalid or already-used email entered: "${manualEmail}"`);
  }
  return manualEmail;
}

/**
 * Fill the Tradeify sign-up form, wait automatically for the user to solve reCAPTCHA,
 * and click Sign Up as soon as the reCAPTCHA token appears.
 */
async function fillTradeifySignup(tradeifyPage, email) {
  console.log(`Opening ${TRADEIFY_SIGNUP_URL}...`);
  await tradeifyPage.goto(TRADEIFY_SIGNUP_URL, { waitUntil: 'domcontentloaded' });

  const emailInput = tradeifyPage.locator('#signup-email');
  await emailInput.waitFor({ state: 'visible', timeout: 25000 });

  await emailInput.fill(email);
  await tradeifyPage.locator('#signup-password').fill(config.password);
  await tradeifyPage.locator('#signup-confirm').fill(config.password);

  const acceptTerms = tradeifyPage.locator('input[name="acceptTerms"]');
  if (await acceptTerms.isVisible().catch(() => false)) {
    if (!(await acceptTerms.isChecked().catch(() => false))) {
      await acceptTerms.check({ force: true });
    }
  }

  console.log(`Auto-filled Tradeify sign-up form for ${email}.`);
  console.log('Waiting for you to solve the reCAPTCHA in the browser (no need to press Enter)...');

  const deadline = Date.now() + config.manualWaitMs;
  while (Date.now() < deadline) {
    // If user already clicked Sign Up and the OTP modal appeared, proceed immediately.
    const otpModalVisible = await tradeifyPage
      .locator('text=/Check your email/i')
      .first()
      .isVisible()
      .catch(() => false);
    if (otpModalVisible) {
      console.log('Detected OTP modal.');
      return;
    }

    // Check if Google reCAPTCHA v2 token is populated.
    const recaptchaToken = await tradeifyPage
      .locator('textarea[name="g-recaptcha-response"]')
      .first()
      .inputValue()
      .catch(() => '');

    if (recaptchaToken && recaptchaToken.trim().length > 0) {
      console.log('reCAPTCHA solved! Clicking Sign Up...');
      const signUpBtn = tradeifyPage.getByRole('button', { name: /^Sign Up$/i }).first();
      await signUpBtn.click();
      await tradeifyPage
        .locator('text=/Check your email/i')
        .first()
        .waitFor({ state: 'visible', timeout: 20000 });
      return;
    }

    await tradeifyPage.waitForTimeout(500);
  }

  throw new Error('Timed out waiting for reCAPTCHA completion.');
}

/**
 * Search the page and all iframes for a 6-digit verification code (supports spaced digits like "4 0 1 0 1 9").
 */
async function extractOtpFromPageOrFrames(page) {
  const contexts = [page, ...page.frames()];
  for (const ctx of contexts) {
    const text = await ctx.locator('body').innerText().catch(() => '');
    if (!text) continue;

    const contextual = text.match(/(?:code|expires)[^\d]{0,80}(\d(?:\s*\d){5})/i);
    if (contextual) return contextual[1].replace(/\s+/g, '');

    const fallback = text.match(/\b(\d(?:\s*\d){5})\b/);
    if (fallback && /tradeify|login code|verification/i.test(text)) {
      return fallback[1].replace(/\s+/g, '');
    }
  }
  return null;
}

/**
 * Switch back to Boomlify, click "View Inbox", open the first Tradeify email, and return the 6-digit code.
 */
async function waitForVerificationCodeInBoomlify(boomlifyPage) {
  await boomlifyPage.bringToFront();
  console.log('Switched back to Boomlify tab. Opening inbox...');

  const viewInboxBtn = boomlifyPage.locator('button:has-text("View Inbox"), a:has-text("View Inbox")').first();
  if (await viewInboxBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
    await viewInboxBtn.click();
    console.log('Clicked View Inbox.');
  }

  console.log('Waiting for Tradeify verification email...');
  const tradeifyMail = boomlifyPage
    .locator('text=/Your Tradeify login code|Tradeify|Be-confident/i')
    .first();
  await tradeifyMail.waitFor({ state: 'visible', timeout: config.manualWaitMs });
  await boomlifyPage.waitForTimeout(500);

  const noEmailSelected = boomlifyPage.locator('text=/No email selected/i').first();
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    if (await noEmailSelected.isVisible().catch(() => false)) {
      await tradeifyMail.click({ force: true }).catch(() => {});
      await tradeifyMail.locator('..').click({ force: true }).catch(() => {});
      const box = await tradeifyMail.boundingBox().catch(() => null);
      if (box) {
        await boomlifyPage.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      }
      await boomlifyPage.waitForTimeout(800);
    }

    const code = await extractOtpFromPageOrFrames(boomlifyPage);
    if (code) {
      console.log(`Extracted verification code: ${code}`);
      return code;
    }
    await boomlifyPage.waitForTimeout(750);
  }

  const manualCode = await promptUser(
    '\n[ACTION REQUIRED] Could not auto-extract the 6-digit code. Paste it here: '
  );
  return manualCode.replace(/\s+/g, '');
}

/**
 * Switch to Tradeify, enter the 6-digit OTP code, and click Continue.
 */
async function submitOtpOnTradeify(tradeifyPage, code) {
  await tradeifyPage.bringToFront();
  console.log(`Switching to Tradeify to enter code ${code}...`);

  await tradeifyPage
    .locator('text=/Check your email/i')
    .first()
    .waitFor({ state: 'visible', timeout: 15000 })
    .catch(() => { });

  const otpInputs = tradeifyPage.locator(
    'input[maxlength="1"]:visible, input[inputmode="numeric"]:visible, input[autocomplete="one-time-code"]:visible, input[type="text"]:visible, input[type="tel"]:visible'
  );

  const count = await otpInputs.count();
  if (count >= 6) {
    for (let i = 0; i < 6; i++) {
      await otpInputs.nth(i).fill(code[i] || '');
    }
  } else if (count >= 1) {
    const first = otpInputs.first();
    await first.click();
    await first.pressSequentially(code, { delay: 60 });
  } else {
    throw new Error('Could not find OTP input boxes on Tradeify.');
  }

  const continueBtn = tradeifyPage.getByRole('button', { name: /^Continue$/i }).first();
  if (await continueBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
    await continueBtn.click();
    console.log('Clicked Continue on Tradeify.');
  }
}

/**
 * Complete the post-signup Rewards Center & first mission username claim flow on Tradeify.
 */
async function completeRewardsOnboarding(tradeifyPage, startingNum) {
  console.log('Waiting for Tradeify dashboard to load...');
  const rewardsNav = tradeifyPage.locator('a:has-text("Rewards"), button:has-text("Rewards")').first();
  await rewardsNav.waitFor({ state: 'visible', timeout: 30000 });
  await rewardsNav.click();
  console.log('Clicked Rewards in top navigation.');

  // 1. Click "Open" on the golden invitation envelope.
  const openBtn = tradeifyPage.getByRole('button', { name: /^Open$/i }).first();
  await openBtn.waitFor({ state: 'visible', timeout: 20000 });
  await openBtn.click();
  console.log('Clicked Open on invitation envelope.');

  // 2. Wait for opening animation to settle and click "Let's go".
  const letsGoBtn = tradeifyPage.locator('button:has-text("Let\'s go"), a:has-text("Let\'s go")').first();
  await letsGoBtn.waitFor({ state: 'visible', timeout: 20000 });
  await tradeifyPage.waitForTimeout(1200);
  await letsGoBtn.click({ force: true });
  await tradeifyPage.waitForTimeout(1200);
  if (await letsGoBtn.isVisible().catch(() => false)) {
    await letsGoBtn.evaluate((el) => el.click()).catch(() => { });
  }
  console.log("Clicked Let's go.");

  // 3. Wait for "Explore Rewards Hub" or "Start first mission" across the main page and any iframes.
  let activeCtx = tradeifyPage;
  let progressed = false;
  const hubDeadline = Date.now() + 20000;

  while (Date.now() < hubDeadline && !progressed) {
    const contexts = [tradeifyPage, ...tradeifyPage.frames()];
    for (const ctx of contexts) {
      const exploreEl = ctx.getByText(/Explore Rewards Hub/i).first();
      if (await exploreEl.isVisible().catch(() => false)) {
        await tradeifyPage.waitForTimeout(600);
        await exploreEl.click({ force: true }).catch(() => { });
        await tradeifyPage.waitForTimeout(800);
        if (await exploreEl.isVisible().catch(() => false)) {
          await exploreEl.evaluate((el) => el.click()).catch(() => { });
        }
        console.log('Clicked Explore Rewards Hub.');
        activeCtx = ctx;
        progressed = true;
        break;
      }

      const missionEl = ctx.getByText(/Start first mission/i).first();
      if (await missionEl.isVisible().catch(() => false)) {
        activeCtx = ctx;
        progressed = true;
        break;
      }
    }
    if (!progressed) {
      await tradeifyPage.waitForTimeout(500);
    }
  }

  if (!progressed) {
    const visibleButtons = await tradeifyPage.locator('button:visible').allInnerTexts().catch(() => []);
    console.log("Visible buttons after Let's go:", visibleButtons.filter(Boolean));
    await promptUser(
      '\n[ACTION REQUIRED] Could not auto-advance past "Let\'s go".\n' +
      'Please click through to the "Your first mission" / username modal in the browser, then press Enter... '
    );
  }

  // 4. Scroll the Terms & Conditions box all the way down, check the box, and click "Start first mission".
  const startMissionBtn = activeCtx.getByText(/Start first mission/i).first();
  if (await startMissionBtn.isVisible({ timeout: 8000 }).catch(() => false)) {
    await activeCtx.evaluate(() => {
      const candidates = Array.from(document.querySelectorAll('div, section'));
      for (const el of candidates) {
        if (el.scrollHeight > el.clientHeight + 20 && /Terms of Service|Introduction/i.test(el.textContent || '')) {
          el.scrollTop = el.scrollHeight;
          el.dispatchEvent(new Event('scroll', { bubbles: true }));
        }
      }
    });
    await tradeifyPage.waitForTimeout(500);

    const agreeCheckbox = activeCtx
      .locator('label:has-text("I agree to the Terms") input[type="checkbox"], input[type="checkbox"]')
      .last();
    if (!(await agreeCheckbox.isChecked().catch(() => false))) {
      await agreeCheckbox.check({ force: true });
    }
    await startMissionBtn.click({ force: true });
    console.log('Accepted terms and clicked Start first mission.');
  }

  // 5. Enter HabibXX username (starting at startingNum, incrementing if taken) and click "Save and claim".
  const usernameInput = activeCtx.getByPlaceholder(/Choose your username/i).first();
  await usernameInput.waitFor({ state: 'visible', timeout: 20000 });

  const saveBtn = activeCtx.locator('button:has-text("Save and claim")').first();
  const finalContinueBtn = activeCtx.getByRole('button', { name: /^Continue$/i }).first();
  const takenError = activeCtx.locator('text=/taken|unavailable|already|exists|not available|in use/i').first();

  let chosenUsername = '';
  for (let offset = 0; offset < 500; offset++) {
    const candidate = `${USERNAME_PREFIX}${startingNum + offset}`;
    await usernameInput.fill('');
    await usernameInput.fill(candidate);
    // Allow debounced availability check to run before reading button/error state.
    await tradeifyPage.waitForTimeout(800);

    let isReady = false;
    const checkDeadline = Date.now() + 4000;
    while (Date.now() < checkDeadline) {
      if (await takenError.isVisible().catch(() => false)) {
        break;
      }
      if (await saveBtn.isEnabled().catch(() => false)) {
        isReady = true;
        break;
      }
      await tradeifyPage.waitForTimeout(300);
    }

    if (!isReady) {
      console.log(`Username ${candidate} unavailable, trying next...`);
      continue;
    }

    await saveBtn.click();

    let claimed = false;
    const submitDeadline = Date.now() + 4500;
    while (Date.now() < submitDeadline) {
      const continueVisible = await finalContinueBtn.isVisible().catch(() => false);
      const inputStillVisible = await usernameInput.isVisible().catch(() => false);
      if (continueVisible || !inputStillVisible) {
        claimed = true;
        break;
      }
      if (await takenError.isVisible().catch(() => false)) {
        break;
      }
      await tradeifyPage.waitForTimeout(400);
    }

    if (claimed) {
      chosenUsername = candidate;
      console.log(`Claimed username: ${chosenUsername}`);
      break;
    }
    console.log(`Username ${candidate} unavailable, trying next...`);
  }

  if (!chosenUsername) {
    throw new Error('Could not claim a HabibXX username after 500 attempts.');
  }

  // 6. Click "Continue" on the final two-option prompt ("Continue" vs "Buy an account").
  await finalContinueBtn.waitFor({ state: 'visible', timeout: 15000 });
  await finalContinueBtn.click();
  console.log('Clicked Continue on the final prompt.');

  // 7. Click "Skip" on the "Earn more Gems" tour popup if shown.
  const skipBtn = activeCtx.getByRole('button', { name: /^Skip$/i }).first();
  if (await skipBtn.isVisible({ timeout: 8000 }).catch(() => false)) {
    await skipBtn.click();
    console.log('Clicked Skip on the tour popup.');
  }

  // 8. Scroll to and click "Christmas Paper Pack" in the Shop section.
  const christmasPack = activeCtx.getByText(/Christmas Paper Pack/i).first();
  await christmasPack.scrollIntoViewIfNeeded().catch(() => {});
  await christmasPack.waitFor({ state: 'visible', timeout: 15000 });
  await christmasPack.click();
  console.log('Clicked Christmas Paper Pack.');

  // 9. Scroll to and click "Have a giveaway code?", enter "VAULTPAPER", and click "Redeem".
  const giveawayTrigger = activeCtx.getByText(/Have a giveaway code/i).first();
  if (await giveawayTrigger.waitFor({ state: 'visible', timeout: 15000 }).then(() => true).catch(() => false)) {
    await giveawayTrigger.scrollIntoViewIfNeeded().catch(() => {});
    await giveawayTrigger.click({ force: true });
    console.log('Clicked Have a giveaway code.');
  }

  const redeemBtn = activeCtx.getByRole('button', { name: /^Redeem$/i }).first();
  await redeemBtn.waitFor({ state: 'visible', timeout: 15000 });
  await redeemBtn.scrollIntoViewIfNeeded().catch(() => {});

  const codeInput = redeemBtn
    .locator('..')
    .locator('input')
    .first()
    .or(activeCtx.locator('input[type="text"]:visible, input:not([type]):visible').last());
  await codeInput.waitFor({ state: 'visible', timeout: 10000 });
  await codeInput.scrollIntoViewIfNeeded().catch(() => {});
  await codeInput.fill('VAULTPAPER');

  await redeemBtn.click();
  console.log('Redeemed code VAULTPAPER.');

  // 10. If "Open without filming" or a "Skip" animation button appears, click it.
  const openWithoutFilmingBtn = activeCtx.getByRole('button', { name: /Open without filming/i }).first();
  if (await openWithoutFilmingBtn.isVisible({ timeout: 8000 }).catch(() => false)) {
    await openWithoutFilmingBtn.click();
    console.log('Clicked Open without filming.');
  }

  const skipAnimationBtn = activeCtx.getByRole('button', { name: /^Skip/i }).first();
  if (await skipAnimationBtn.isVisible({ timeout: 10000 }).catch(() => false)) {
    await skipAnimationBtn.click();
    console.log('Skipped pack opening animation.');
  }

  return chosenUsername;
}

async function main() {
  const { usedEmails, nextUsernameNum } = await loadStateFromResults();
  const launchOptions = {
    headless: config.headless,
    channel: process.env.USE_BUNDLED_CHROMIUM === 'true' ? undefined : 'chrome',
    args: ['--start-maximized'],
  };
  const browser = await chromium.launch(launchOptions);
  const context = await browser.newContext({ viewport: null });
  let email = '';
  let username = '';

  try {
    const boomlifyPage = await context.newPage();
    email = await obtainBoomlifyEmail(boomlifyPage, usedEmails);
    console.log(`Generated fresh Boomlify email: ${email}`);

    const tradeifyPage = await context.newPage();
    await fillTradeifySignup(tradeifyPage, email);

    const code = await waitForVerificationCodeInBoomlify(boomlifyPage);
    await submitOtpOnTradeify(tradeifyPage, code);

    username = await completeRewardsOnboarding(tradeifyPage, nextUsernameNum);

    await saveResult({
      email,
      username,
      status: 'SUCCESS',
      note: 'Account created, verified, and first mission claimed',
    });

    await promptUser(
      '\n[DONE] Automation complete! The browser tabs will stay open.\nPress Enter here whenever you want to close the browser... '
    );
  } catch (err) {
    await saveResult({
      email,
      username,
      status: 'FAILED',
      note: err.message,
    });
    console.error('Automation error:', err.message);
    await promptUser(
      '\n[PAUSED] Keeping the browser open so you can finish manually.\nPress Enter here when you are ready to close the browser... '
    );
    throw err;
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('Automation failed:', err);
  process.exitCode = 1;
});
