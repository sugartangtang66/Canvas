# Manual Canvas task node

Use `tkZiniaoManualPublish` when automatic Seller Center shop/country/account
loading is paused or unreliable. It is a task-definition node, not a second
publisher implementation. It keeps the existing media upload, cover, copy,
hashtags, product, disclosure, task-snapshot, queue, worker and read-only audit
stages.

The operator selects managed or self-operated mode with the button beside
“Load environments,” then enters the complete Seller Center shop name, an
uppercase two-letter country code, and the real TikTok marketing handle
(`user` followed by digits). The Ziniao browser environment is selected from
the environment list. This distinction matters: the browser environment
supplies the exact `store_id` needed to start/recover the profile, while the
typed shop is the Seller Center merchant context inside that browser.

The node validates the shape of these values and sends a `tk-ziniao-task/v1`
snapshot to one `tkZiniaoControl` node. The controller retains the existing
shop/country switching scripts, expected-context fingerprint checks, upload ->
account -> form -> optional product -> audit order, and final-submit block. A
typed value is not evidence of existence or posting permission; the controller
must read it back from the active Seller Center page. No publish or schedule
endpoint may be called.

The self-operated adapter uses its standalone video-upload drawer and clicks
the explicit “Upload video” action after verifying the selected file. Account,
product, copy, cover, disclosure, and read-only audit stages remain shared with
the managed workflow. The former automatic-context node is removed from the
create menu; saved nodes migrate to the manual node when opened. For a new task,
connect the manual node output to exactly one controller and press its single
“提交到总控” action after all fields are complete.
