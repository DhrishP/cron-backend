const dailySpendUrl = 'https://cron-backend-phi.vercel.app/api/cron/finance/daily-spend';

export default {
  async scheduled(controller, env) {
    if (!env.DAILY_SPEND_CRON_SECRET) {
      throw new Error('DAILY_SPEND_CRON_SECRET is missing');
    }

    const response = await fetch(dailySpendUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.DAILY_SPEND_CRON_SECRET}` },
      signal: AbortSignal.timeout(25_000),
    });

    if (!response.ok) throw new Error(`Daily spend endpoint returned HTTP ${response.status}`);

    const { duplicate, skipped } = await response.json();
    console.log('Daily spend trigger', {
      scheduledAt: new Date(controller.scheduledTime).toISOString(),
      outcome: skipped || (duplicate ? 'already-sent' : 'sent'),
    });
  },
};
