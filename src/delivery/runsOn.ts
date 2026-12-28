import type { NewQuestion } from './deliveryRepo.js';

/**
 * Where a project FlightDeck made runs. The tech lead says so once; from then on every agent writes for that place, and
 * the release steps are for it. FlightDeck has no access to either. Plain rules, no AI.
 */

export type RunsOn = 'vercel' | 'aws';
const PLACES: readonly RunsOn[] = ['vercel', 'aws'];
export const PLACE_NAME: Readonly<Record<RunsOn, string>> = { vercel: 'Vercel', aws: 'In-house AWS' };

/** Marks the question about the place among the ordinary ones. */
export const RUNS_ON = 'runs_on';

export const placeQuestion = (name: string): NewQuestion => ({
  decision: RUNS_ON, from: 'devops', toRole: 'tech_lead', options: PLACES.map((p) => PLACE_NAME[p]), question: `Where will “${name}” run?`,
  why: 'The code and the release steps are written for that place, and I ask only once. Vercel: you connect the repository there once, and it builds every merge by itself. It is outside TLE’s own account, so real personal data does not belong there unless its database is in India and TLE agreed to it. In-house AWS: your team puts it live in TLE’s own account, in India.',
});
export const placePicked = (label: string | undefined): RunsOn | null => PLACES.find((p) => PLACE_NAME[p] === label) ?? null;

/** What every agent is told about the place. */
export const PLACE_LINE: Readonly<Record<RunsOn, string>> = {
  vercel: 'It runs on Vercel, which builds the repository by itself. Server code runs there as short functions: no program that keeps running, no timers of its own, and nothing kept in memory or on disk between two calls. Settings and secrets come from Vercel’s environment variables.',
  aws: 'It runs in TLE’s own AWS account, in India.',
};

/** What differs in a release plan. */
export interface ReleasePlace {
  heading: string;
  /** The example in the shape of the answer. */
  services: string;
  envs: string;
  /** The steps that have to be there. */
  needs: readonly ('dev' | 'uat' | 'prod')[];
  /** What the agent must know about the place. */
  facts: string;
  /** Named in a plan, these belong to another place. */
  strangers: RegExp | null;
  /** For the rollback point. */
  wayBack: string;
  wayBackShort: string;
}

const VERCEL_FACTS = `This project runs on Vercel, not on AWS. Where your standing instructions speak of AWS, Vercel counts here. How it works there:
- The repository is connected to one Vercel project. Each branch gets a preview address, and what is merged into the main branch is built for production by itself.
- "uat" is the build nobody is sent to yet: the preview, or the production build that waits. "prod" is "Promote to Production" for exactly that build. "dev" is not needed.
- Once, if nobody did it yet: connect the repository; switch off "Auto-assign Custom Production Domains" (project settings, Environments, Production, Branch Tracking), so that a merge does not go live before it is accepted; set the function region to Mumbai (bom1); enter the settings for Preview and for Production.
- A changed setting counts from the next deployment on.
- Vercel deploys a private repository only when the account that made the commit is a member there. FlightDeck commits with its own GitHub account, so that one has to be a member. A private repository of a GitHub organisation needs a paid plan.
- The way back is Instant Rollback to the deployment before. After it, new merges do not go live until somebody promotes one. It does not take a change of the database back.
- Vercel holds no database. The database has to be in India too (for example a Postgres in ap-south-1). Neon has no region there.`;

export const RELEASE_PLACE: Readonly<Record<RunsOn, ReleasePlace>> = {
  aws: {
    heading: 'What changes in AWS', services: 'ECS service, RDS, S3, SQS ...', envs: 'dev | uat | prod', needs: ['dev', 'uat', 'prod'], facts: '', strangers: null,
    wayBack: '**Before you deploy:** tag the image that runs in production now, so there is something to go back to. FlightDeck has no access to it.', wayBackShort: 'Tag the running image before you deploy.',
  },
  vercel: {
    heading: 'What changes on Vercel', services: 'Vercel project, function, domain, database, storage ...', envs: 'uat | prod', needs: ['uat', 'prod'], facts: VERCEL_FACTS, strangers: /\b(?:ECS|ECR|EC2|EKS|Fargate|Lambda|CloudFront|CodePipeline|CodeDeploy|Elastic Beanstalk)\b/g,
    wayBack: '**The way back is there already:** Vercel keeps the deployments before this one, and Instant Rollback goes back to the last of them. FlightDeck has no access to it.', wayBackShort: 'Vercel keeps the deployment before this one.',
  },
};

/** Vercel's own regions outside India, as it names them. */
export const VERCEL_ABROAD = /\b(?:arn1|cdg1|cle1|cpt1|dub1|dxb1|fra1|gru1|hkg1|hnd1|iad1|icn1|kix1|lhr1|pdx1|sfo1|sin1|syd1|yul1)\b/gi;

/** What the person is told when the release steps are ready. `code`: where the approved code is. */
export const releaseQuestion = (place: RunsOn | null, code: string | undefined): string =>
  place === 'vercel' && code
    ? `The approved code is in ${code}, and Vercel builds it from there once the repository is connected. I cannot see Vercel, so your team does the rest with the steps in the release notes. How did it go?`
    : `${code ? `The approved code is in ${code}. It is` : 'The change is approved, and it is'} not on a server yet: I cannot do that part. Your team puts it live with the steps in the release notes. How did it go?`;
