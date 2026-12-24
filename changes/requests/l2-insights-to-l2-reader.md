# L2.insights → L2.reader: names in `facebook_list_reels`

`facebook_reel_insights` is now `facebook_get_reel_insights` (the old name is an alias) and
`facebook_post_insights` is deprecated. In `src/tools/reader.ts`, the `facebook_list_reels`
description names both: use `facebook_get_reel_insights`, and `facebook_get_posts_insights` in
"cannot read a Reel at all". `src/tools/reader.test.ts` pins the old Reel name.
