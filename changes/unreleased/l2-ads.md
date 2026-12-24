### Added

- **Ads approvals show what is at stake (SEC-03).** The preview and the confirmation prompt of every ads write except the image upload now carry the object name, the current and the new budget in the account currency, and the worst-case spend. A budget that could not be read is shown as such; it never blocks the preview or skips the confirmation.
- **`facebook_get_ads_insights` echoes the `window` it covers.** Here `until` is inclusive, unlike in the other tools, and the result says so with `until_inclusive: true`.
- **`doctor` warns when ads write tools are loaded without `FB_ADS_BUDGET_CEILING`.**

### Changed

- **BREAKING: ads writes that can spend need `FB_ADS_BUDGET_CEILING` (SEC-04).** Without it, these are refused, the preview included: activating a campaign, ad set or ad, raising a budget or a spend cap, `facebook_update_ad_set_targeting`, `facebook_boost_post`, and `facebook_duplicate_ad_object` when the copy carries a budget. To fix it, set the variable to the largest daily or lifetime budget a write may set, in minor units of the ad account currency, and restart. Reads, pausing, archiving, deleting, and lowering a budget or a cap work without it; pass `level` when lowering a budget, because the current one is not read without it.
- **BREAKING: activating an object is held to the ceiling.** When the object has no spend cap of its own, the budget it already has must be within `FB_ADS_BUDGET_CEILING`. For an object without a budget, the budgets of its parent or of its ad sets count. When they cannot be read, for example because `level` is missing, the activation is refused.
- **BREAKING: `facebook_upload_ad_image` always needs the `plan_id` of a preview.** Its description said so, but with `FB_WRITE_MODE=apply` it uploaded on the first call.
- **Tools renamed.** `facebook_ads_insights` is now `facebook_get_ads_insights`, `facebook_ads_report_status` is `facebook_get_ads_report_status`, and `facebook_list_adsets` is `facebook_list_ad_sets`.
- **Arguments renamed.** `adset_id` is now `ad_set_id` in the two targeting tools, and `page_id` is `profile` in `facebook_boost_post`.
- **`facebook_boost_post` declares `destructiveHint: true`,** so clients that ask before destructive tools ask for it too.
- **`fields` takes an array of names in the ads read tools,** and listings, insights and report results carry their advice in `notes`, also joined in the deprecated `note`.
- **Refusals about Advantage+ shopping and app campaigns and about breakdowns have the category `unsupported`** and say what to do instead. Meta's own refusals are recognised by their text; none has been seen on the live API yet.

### Deprecated

- **The old ads tool and argument names above, and `fields` as a comma-separated string.** They keep working in 1.x.
