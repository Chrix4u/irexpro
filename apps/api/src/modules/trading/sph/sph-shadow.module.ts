import { Module } from '@nestjs/common';
import { SphShadowObserverService } from './sph-shadow-observer.service';
import { SphShadowStatusController } from './sph-shadow-status.controller';

/** SPH-001 research module. SHADOW-only; exports the observer for the loop. */
@Module({
  providers: [SphShadowObserverService],
  controllers: [SphShadowStatusController],
  exports: [SphShadowObserverService],
})
export class SphShadowModule {}
