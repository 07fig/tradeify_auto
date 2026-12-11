# Boomlify + Tradeify Sign-Up Automation

Playwright automation script (Node.js) that opens [boomlify.com](https://boomlify.com) to obtain a temporary email address, fills out the sign-up form at `https://app-f.tradeify.co/auth/sign-up`, and switches back to the Boomlify inbox to watch for the verification email.

## Prerequisites

Node.js is required. On macOS with Homebrew:

```bash
brew install node
```

## Setup

1. Install dependencies and Playwright Chromium:

```bash
npm install
npx playwright install chromium
```

2. Create a `.env` file from the template and customize your account details:

```bash
cp .env.example .env
```

## Usage

```bash
npm start
```

The browser launches in headed mode (`HEADLESS=false` by default) in a fresh context each run:
1. Opens `https://boomlify.com`, clicks **Create** to generate a brand-new temporary email (ignoring example addresses and any emails already logged in `results.txt`).
2. Opens `https://app-f.tradeify.co/auth/sign-up`, fills in the form fields, and pauses so you can solve the CAPTCHA and submit.
3. Switches back to the Boomlify tab to wait for the verification email, then logs `SUCCESS` or `FAILED` (along with the email and timestamp) to `results.txt`.
