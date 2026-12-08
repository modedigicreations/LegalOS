import { Controller, Get, Module } from '@nestjs/common';
import { LEGALOS_NON_RELIANCE_DISCLAIMER } from '@legalos/contracts';
import { AccountModule } from './account/account.module.js';
import { CourtModule } from './court/court.module.js';
import { ClientMoneyModule } from './client-money/client-money.module.js';
import { FeeNotesModule } from './fee-notes/fee-notes.module.js';
import { EvidenceModule } from './evidence/evidence.module.js';
import { SignaturesModule } from './signatures/signatures.module.js';
import { PropertyCompletionModule } from './property/property.module.js';
import { CacModule } from './cac/cac.module.js';
import { ClientUpdatesModule } from './client-updates/client-updates.module.js';
import { ComplianceModule } from './compliance/compliance.module.js';
import { AuthModule } from './auth/auth.module.js';
import { ContractsModule } from './contracts/contracts.module.js';
import { MattersModule } from './matters/matters.module.js';
import { ObligationsModule } from './obligations/obligations.module.js';
import { PlatformModule } from './platform/platform.module.js';
import { PortalModule } from './portal/portal.module.js';
import { Public, SecurityModule } from './security/security.module.js';

@Controller('api/v1/health')
export class HealthController {
  @Public()
  @Get()
  check() {
    return {
      status: 'ok',
      service: 'legalos-api',
      securityPosture: 'HIGH_ASSURANCE_RLS_WORM_HASHCHAIN',
      guardrail: LEGALOS_NON_RELIANCE_DISCLAIMER,
    };
  }
}

@Module({
  imports: [
    SecurityModule,
    AuthModule,
    AccountModule, CourtModule, ClientMoneyModule, FeeNotesModule, EvidenceModule, SignaturesModule, PropertyCompletionModule, CacModule, ClientUpdatesModule, ComplianceModule,
    MattersModule,
    ObligationsModule,
    ContractsModule,
    PortalModule,
    PlatformModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
