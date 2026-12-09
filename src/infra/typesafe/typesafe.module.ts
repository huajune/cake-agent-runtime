import { Module } from '@nestjs/common';
import { TypesafeClientService } from './typesafe-client.service';

/** TypeSafe System One（Jev）客户端；当前只由入站守卫语义判定使用。 */
@Module({
  providers: [TypesafeClientService],
  exports: [TypesafeClientService],
})
export class TypesafeModule {}
