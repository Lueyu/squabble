import { Module } from '@nestjs/common';
import { CouncilModule } from '../council/council.module';
import { LocalAgentsModule } from '../local-agents/local-agents.module';
import { ResearchCoreModule } from '../research-core/research-core.module';
import { TeamStore } from './team-store';
import { TeamsService } from './teams.service';
import { TeamVersionService } from './team-version.service';
import { TeamRuntimeAdapter } from './team-runtime-adapter';
import { TeamCommissionService } from './team-commission.service';
import { TeamCommissionWorker } from './team-commission.worker';
import { TeamDecisionService } from './team-decision.service';
import { TeamSourceAccessService } from './team-source-access.service';
import { TeamWorkPlanPreviewService } from './team-work-plan-preview.service';
import { TeamBlueprintPlannerService } from './team-blueprint-planner.service';
import { TeamsController } from './teams.controller';
@Module({ imports: [CouncilModule, LocalAgentsModule, ResearchCoreModule], controllers: [TeamsController], providers: [TeamStore, TeamsService, TeamVersionService, TeamRuntimeAdapter,
        TeamCommissionService, TeamCommissionWorker, TeamDecisionService, TeamSourceAccessService, TeamWorkPlanPreviewService, TeamBlueprintPlannerService], exports: [TeamsService, TeamStore, TeamCommissionService, TeamDecisionService] })
export class TeamsModule {
}
