// The people's API as one table, in the order the main thread matches it; the reader threads (src/reader.ts) match the
// same table, so a path a reader takes is the route main would run (#1628).
import { usageRoutes } from './usage.ts';
import { appRoutes } from './app.ts';
import { peopleRoutes } from './people.ts';
import { projectRoutes } from './projects.ts';
import { cloudHelperRoutes } from './cloud-helpers.ts';
import { reviewRoutes } from './reviews.ts';
import { ticketRoutes } from './tickets.ts';
import { ticketCardRoutes } from './ticket-cards.ts';
import { ticketCallRoutes } from './ticket-calls.ts';
import { stepRoutes } from './steps.ts';
import { proposalRoutes } from './proposals.ts';
import { memoryCuratorRoutes } from './memory-curator.ts';
import { fileRoutes } from './files.ts';
import { machineRoutes } from './machines.ts';
import { jobRoutes } from './jobs.ts';
import { schedAskRoutes } from './sched-ask.ts';
import { minionJobRoutes } from './minion-jobs.ts';
import { heavyBuildRoutes } from './heavy-builds.ts';
import { ciStoreRoutes } from './ci-store.ts';
import { ciPoolRoutes } from './ci-pool.ts';
import { schedJobsRoutes } from './sched-jobs.ts';
import { attentionRoutes } from './attention.ts';
import { ownerBusyRoutes } from './owner-busy.ts';
import { runnerProbeRoutes } from './runner-probe.ts';
import { desktopRoutes } from './desktop.ts';
import { pushRoutes } from './push.ts';
import { timeLogRoutes } from './time-log.ts';
import { dayStripsRoutes } from './day-strips.ts';
import { lookBookRoutes } from './look-book.ts';
import { cabalRoutes } from './cabals.ts';
import { unitRoutes } from './units.ts';
import { contraptionRoutes } from './contraptions.ts';
import { skillRoutes } from './skills.ts';
import { goneLiveRoutes } from './gone-live.ts';
import { urgentRoutes } from './urgent.ts';
import { schemePauseRoutes } from './scheme-pause.ts';
import { shipHoldRoutes } from './ship-hold.ts';
import { cardHoldRoutes } from './card-hold.ts';
import { workerRoutes } from './workers.ts';
import { roleSetupRoutes } from './role-setup.ts';
import { settingsAskRoutes } from './settings-ask.ts';
import { lendRoutes } from './machine-lend.ts';
import { judgeRoutes } from './judge.ts';
import { youtubeRoutes } from './youtube.ts';
import { machineFolderRoutes, machineTaskRoutes } from './machine-folders.ts';

export const apiRoutes = [
  ...usageRoutes,
  ...appRoutes,
  ...peopleRoutes,
  ...projectRoutes,
  ...cloudHelperRoutes,
  ...reviewRoutes,
  ...ticketRoutes,
  ...ticketCardRoutes,
  ...ticketCallRoutes,
  ...stepRoutes,
  ...timeLogRoutes,
  ...dayStripsRoutes,
  ...lookBookRoutes,
  ...cabalRoutes,
  ...proposalRoutes,
  ...memoryCuratorRoutes,
  ...fileRoutes,
  ...machineRoutes,
  ...jobRoutes,
  ...minionJobRoutes,
  ...heavyBuildRoutes,
  ...ciStoreRoutes,
  ...ciPoolRoutes,
  ...schedJobsRoutes,
  ...schedAskRoutes,
  ...attentionRoutes,
  ...ownerBusyRoutes,
  ...runnerProbeRoutes,
  ...desktopRoutes,
  ...pushRoutes,
  ...unitRoutes,
  ...contraptionRoutes,
  ...skillRoutes,
  ...workerRoutes,
  ...roleSetupRoutes,
  ...lendRoutes,
  ...settingsAskRoutes,
  ...machineFolderRoutes,
  ...machineTaskRoutes,
  ...urgentRoutes,
  ...goneLiveRoutes,
  ...schemePauseRoutes,
  ...shipHoldRoutes,
  ...cardHoldRoutes,
  ...judgeRoutes,
  ...youtubeRoutes,
];
