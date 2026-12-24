# L2.ads → integrator: requests to Meta that wait for D3, and texts outside the lane

- **META-03, after live check D3.** In `boostStepBody` (`src/api/ads-create.ts`), move `bid_strategy` from
  the campaign body to the ad set body, beside `bid_amount`: the boost campaign has no budget of its own.
  Then read `bid_strategy` back from the ad set in the smoke. Nothing sent to Meta changed in this lane.
- **META-04, after live check D3.** "Per 1000 impressions" is wrong for engagement and traffic. The unit
  follows the optimisation goal: `POST_ENGAGEMENT` per engagement, `LINK_CLICKS` per link click, `REACH` per
  1,000 people reached. Three strings: the warning and the summary in `planBoost`, and the description of
  `bid_amount_minor` in `src/tools/ads-create.ts`.
- **`src/guards.independent.test.ts` M17.** The tier mutant is killed by the denied confirmation thrown from
  the preview call, before the first assertion. Catching that call would make the failure read better.
