-- LinkedIn posts published earlier get the link built from their id.
UPDATE "posts" SET "published_url" = 'https://www.linkedin.com/feed/update/' || "platform_post_id" || '/'
WHERE "platform" = 'linkedin' AND "published_url" IS NULL AND "platform_post_id" ~ '^urn:li:(share|ugcPost):[0-9]+$';
