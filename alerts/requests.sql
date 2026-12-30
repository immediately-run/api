-- Requests per Worker and hour of the last week, for "how much traffic is on Cloudflare now?".
-- Staging's dataset is worker_requests_staging.
SELECT
  toStartOfInterval(toDateTime(double4 / 1000), INTERVAL '1' HOUR) AS hour,
  blob1 AS worker,
  SUM(_sample_interval * double1) AS requests,
  SUM(_sample_interval * double2) AS errors
FROM worker_requests
WHERE timestamp > NOW() - INTERVAL '7' DAY
GROUP BY hour, worker
ORDER BY hour, worker
