// Plans live in code, not the database: they change rarely, and changing one
// should go through code review. Accounts store only the plan id.
export const PLANS = {
  free: {
    name: 'Free',
    monthlyCredits: 100, // granted on sign-up
    requestsPerMinute: 60, // per account, across all its keys
    maxConcurrentJobs: 2, // enforced in part 4 (generation jobs)
  },
  pro: {
    name: 'Pro',
    monthlyCredits: 2000,
    requestsPerMinute: 600,
    maxConcurrentJobs: 10,
  },
} as const;

export type PlanId = keyof typeof PLANS;
