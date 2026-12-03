import { CandidateProgressModule } from '@biz/candidate-progress/candidate-progress.module';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { LlmModule } from '@/llm/llm.module';
import { HostingConfigModule } from '@biz/hosting-config/hosting-config.module';
import { InterventionModule } from '@biz/intervention/intervention.module';
import { BizMessageModule } from '@biz/message/message.module';
import { MemoryModule } from '@memory/memory.module';
import { NotificationModule } from '@notification/notification.module';
import { ToolModule } from '@tools/tool.module';
import { TypesafeModule } from '@infra/typesafe/typesafe.module';
import { InputGuardrailService } from './input/input-guard.service';
import { PromptInjectionDetector } from './input/prompt-injection-detector';
import { PromptSecurityObserverService } from './input/prompt-security-observer.service';
import { RiskInterceptService } from './input/risk-intercept.service';
import { SemanticRiskScreenService } from './input/semantic-risk-screen.service';
import { SemanticRiskConfig } from './input/semantic-risk.config';
import { OutputGuardrailService } from './output/output-guardrail.service';
import { SemanticOutputGuardService } from './output/semantic-output-guard.service';
import { HardRulesService } from './output/rules/hard-rules.service';

@Module({
  imports: [
    CandidateProgressModule,
    ConfigModule,
    LlmModule,
    HostingConfigModule,
    InterventionModule,
    BizMessageModule,
    MemoryModule,
    NotificationModule,
    // 出站守卫「声称已报名但无工单」读本轮预约快照镜像（BookingSnapshotService）。
    ToolModule,
    TypesafeModule,
  ],
  providers: [
    InputGuardrailService,
    PromptInjectionDetector,
    PromptSecurityObserverService,
    RiskInterceptService,
    SemanticRiskConfig,
    SemanticRiskScreenService,
    SemanticOutputGuardService,
    HardRulesService,
    OutputGuardrailService,
  ],
  exports: [
    InputGuardrailService,
    PromptInjectionDetector,
    PromptSecurityObserverService,
    RiskInterceptService,
    HardRulesService,
    OutputGuardrailService,
  ],
})
export class GuardrailModule {}
