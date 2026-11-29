import { env } from "@/lib/env";

/** The address this instance registers as a bot's webhook, and the only one it may remove. */
export function telegramWebhookUrl(): string {
  return `${env.APP_URL}/api/webhooks/telegram`;
}
