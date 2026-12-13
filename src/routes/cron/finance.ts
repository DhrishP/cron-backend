import { Router, Request, Response } from 'express';
import { MongoServerError } from 'mongodb';
import { getDb } from '../../db/mongo.js';
import { logCronExecution, logInfo, logError } from '../../services/logger.js';
import { getDailySpend } from '../../services/transactions.service.js';
import {
  sendDailySpendAlert,
  sendMonthlySummaryAlert,
  MonthlySummaryData,
  fetchMonthlySummaryFromDb,
  fetchSubscriptionRenewals,
  sendRenewalAlert,
} from '../../services/telegram.js';
import { CronJobResponse } from '../../types/index.js';

export const financeCronRouter = Router();

financeCronRouter.post('/daily-spend', async (_req: Request, res: Response) => {
  const jobName = 'finance-daily-spend';
  const start = Date.now();
  const windowStart = new Date(start).setUTCHours(16, 30, 0, 0); // 10:00 p.m. IST
  const windowEnd = windowStart + 30 * 60_000;

  if (start < windowStart || start >= windowEnd) {
    res.json({ success: true, skipped: 'outside-delivery-window' });
    return;
  }

  try {
    const spend = await getDailySpend(new Date(start));
    const db = await getDb();
    const deliveries = db.collection<{ _id: string; claimedAt: Date }>('daily_spend_notifications');
    try {
      // Replace an earlier out-of-window claim from the old scheduler.
      await deliveries.updateOne(
        { _id: spend.day, claimedAt: { $lt: new Date(windowStart) } },
        { $set: { claimedAt: new Date(start) } },
        { upsert: true },
      );
    } catch (error) {
      if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
      res.json({ success: true, duplicate: true });
      return;
    }

    try {
      if (!await sendDailySpendAlert(spend)) throw new Error('Telegram delivery failed');
    } catch (error) {
      await deliveries.deleteOne({ _id: spend.day, claimedAt: new Date(start) });
      throw error;
    }

    logCronExecution(jobName, Date.now() - start, 'success', { day: spend.day });
    res.json({ success: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    logCronExecution(jobName, Date.now() - start, 'failed', { error: message });
    res.status(500).json({ success: false, error: 'Daily spend notification failed' });
  }
});

/**
 * Endpoint for cron-job.org to trigger monthly financial summary
 * Calculates true burn rate and delivers a breakdown to Telegram
 */
financeCronRouter.all('/summary', async (_req: Request, res: Response) => {
  const startTime = Date.now();
  const jobName = 'finance-monthly-review';

  try {
    logInfo(`Executing cron job: ${jobName}`);

    const summaryData = await fetchMonthlySummaryFromDb();

    // Send Telegram Notification
    const telegramSent = await sendMonthlySummaryAlert(summaryData);

    const durationMs = Date.now() - startTime;
    logCronExecution(jobName, durationMs, 'success', { ...summaryData, telegramSent });

    const response: CronJobResponse = {
      success: true,
      jobName,
      timestamp: new Date().toISOString(),
      durationMs,
      result: {
        ...summaryData,
        telegramAlertDelivered: telegramSent,
      },
    };

    res.status(200).json(response);
  } catch (error) {
    const durationMs = Date.now() - startTime;
    const errorMsg = error instanceof Error ? error.message : 'Unknown error';
    logCronExecution(jobName, durationMs, 'failed', { error: errorMsg });

    const response: CronJobResponse = {
      success: false,
      jobName,
      timestamp: new Date().toISOString(),
      durationMs,
      error: errorMsg,
    };

    res.status(500).json(response);
  }
});

/**
 * Endpoint for cron-job.org to check for expiring subscriptions (3m, 6m, 12m)
 * and send proactive Telegram alerts when renewal is due.
 */
financeCronRouter.all('/renewals', async (req: Request, res: Response) => {
  const startTime = Date.now();
  const jobName = 'finance-subscription-renewals';

  try {
    logInfo(`Executing cron job: ${jobName}`);

    const daysQuery = req.query.days ? parseInt(req.query.days as string, 10) : 30;
    const daysAhead = isNaN(daysQuery) ? 30 : daysQuery;
    const forceAlert = req.query.force === 'true';

    const allRenewals = await fetchSubscriptionRenewals(daysAhead);
    const expiringSoon = allRenewals.filter(r => r.isExpiringSoon || r.isOverdue);

    let telegramSent = false;
    if (expiringSoon.length > 0) {
      telegramSent = await sendRenewalAlert(expiringSoon);
    } else if (forceAlert && allRenewals.length > 0) {
      // Force preview of earliest 3 subscriptions
      telegramSent = await sendRenewalAlert(allRenewals.slice(0, 3));
    }

    const durationMs = Date.now() - startTime;
    logCronExecution(jobName, durationMs, 'success', {
      totalSubscriptions: allRenewals.length,
      expiringCount: expiringSoon.length,
      daysAhead,
      telegramSent,
    });

    const response: CronJobResponse = {
      success: true,
      jobName,
      timestamp: new Date().toISOString(),
      durationMs,
      result: {
        totalSubscriptions: allRenewals.length,
        expiringSoonCount: expiringSoon.length,
        daysAhead,
        telegramAlertDelivered: telegramSent,
        expiringSoon,
      },
    };

    res.status(200).json(response);
  } catch (error) {
    const durationMs = Date.now() - startTime;
    const errorMsg = error instanceof Error ? error.message : 'Unknown error';
    logCronExecution(jobName, durationMs, 'failed', { error: errorMsg });

    const response: CronJobResponse = {
      success: false,
      jobName,
      timestamp: new Date().toISOString(),
      durationMs,
      error: errorMsg,
    };

    res.status(500).json(response);
  }
});
