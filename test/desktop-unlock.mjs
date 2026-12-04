// Isolated packaged tests unlock their own temporary copy, never the live app.
export async function managerWindow(app, password) {
  const first = await app.firstWindow();
  await first.locator('#unlock-form, #count').first().waitFor({ state: 'attached' });
  if (await first.locator('#unlock-form').count()) {
    if (!password) throw new Error('Supply API_SWITCHBOARD_QA_UNLOCK_PASSWORD for packaged testing.');
    await first.locator('#startup-password').fill(password);
    await first.locator('#unlock-submit').click();
  }
  for (let attempt = 0; attempt < 400; attempt++) {
    const main = app.windows().find(page => /\/index\.html$/.test(page.url()));
    if (main) { await main.locator('#count').waitFor({ state: 'attached' }); return main; }
    await new Promise(resolve => setTimeout(resolve, 75));
  }
  throw new Error('Isolated manager window did not open.');
}
