import { Module } from '@nestjs/common';
import { F6bShadowObserverService } from './f6b-shadow-observer.service';
import { F6bShadowStatusController } from './f6b-shadow-status.controller';

@Module({
  providers: [F6bShadowObserverService],
  controllers: [F6bShadowStatusController],
  exports: [F6bShadowObserverService],
})
export class F6bShadowModule {}
