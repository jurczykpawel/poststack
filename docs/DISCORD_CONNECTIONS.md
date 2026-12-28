# Publish to Discord (PRO)

In Discord, open **Edit Channel → Integrations → Webhooks** on a regular text channel. Select **New Webhook**, choose the text channel, give it a recognizable name and select **Copy Webhook URL**. Keep the URL private. Anyone with it can post to the channel.

In **Channels → Connect channel → Discord**, paste the URL and connect. PostStack checks the webhook and displays its name. Assign the channel to a brand, select the brand in Compose and schedule a post. Forum channels require a thread and are unsupported.

For API clients, send `POST /api/v1/channels/connect-token` with scope `channels:write` and JSON fields `platform` set to `discord` and `token` set to the full webhook URL. PostStack identifies the connection by the Discord channel ID. A replacement webhook for the same channel updates the existing connection.

Messages allow 2,000 characters including links and up to 10 ordered photos or videos, each up to 20 MiB. Discord may reject a large combined upload. Mentions do not notify recipients. This integration only publishes posts.

If delivery is uncertain, check the text channel before resending. If the webhook was deleted, create a replacement in the same text channel and paste its URL into **Reconnect Discord**. Verify that the channel is active, its brand is unchanged and the held posts in Queue still target it.
