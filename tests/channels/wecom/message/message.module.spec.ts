import { Module, type ModuleMetadata, type Provider, type Type } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { Socket } from 'node:net';
import { ApiConfigModule } from '@infra/config/api-config.module';
import { GroupRouteCredentialsService } from '@channels/adapters/wecom-stride/credentials/group-route-credentials.service';
import { ChannelsModule } from '@channels/channels.module';

import { DashboardAccessService } from '@infra/server/dashboard-access/dashboard-access.service';
import { WecomDirectoryService } from '@biz/hosting-config/services/wecom-directory.service';
@Module({
  providers: [
    { provide: DashboardAccessService, useValue: {} },
    { provide: WecomDirectoryService, useValue: {} },
  ],
  exports: [DashboardAccessService, WecomDirectoryService],
})
class ExternalDependenciesStubModule {}

describe('ChannelsModule credential provider visibility', () => {
  it('resolves the real credential provider through module imports without external clients', async () => {
    const socket = jest.spyOn(Socket.prototype, 'connect').mockImplementation(() => {
      throw new Error('External connections are forbidden in module assembly tests');
    });
    const fetch = jest.spyOn(global, 'fetch').mockImplementation(async () => {
      throw new Error('External HTTP is forbidden in module assembly tests');
    });
    try {
      const builder = Test.createTestingModule({ imports: [ChannelsModule] });
      const imports = Reflect.getMetadata(MODULE_METADATA.IMPORTS, ChannelsModule) as NonNullable<
        ModuleMetadata['imports']
      >;
      // Keep the actual configuration modules. Replace unrelated application modules
      // before Nest instantiates providers, rather than booting real Redis/DB clients.
      for (const imported of imports) {
        const target =
          typeof imported === 'object' && 'forwardRef' in imported
            ? imported.forwardRef()
            : imported;
        if (target !== ConfigModule && target !== ApiConfigModule)
          builder.overrideModule(target as Type<unknown>).useModule(ExternalDependenciesStubModule);
      }
      const providers = Reflect.getMetadata(
        MODULE_METADATA.PROVIDERS,
        ChannelsModule,
      ) as Provider[];
      for (const provider of providers) {
        const token = typeof provider === 'function' ? provider : provider.provide;
        if (token !== GroupRouteCredentialsService) builder.overrideProvider(token).useValue({});
      }
      builder.overrideProvider(ConfigService).useValue({
        get: (key: string) =>
          ({
            STRIDE_API_BASE_URL: 'https://group.fixture.invalid',
            STRIDE_ENTERPRISE_API_BASE_URL: 'https://enterprise.fixture.invalid',
          })[key],
      });
      const module = await builder.compile();
      try {
        expect(module.get(GroupRouteCredentialsService)).toBeInstanceOf(
          GroupRouteCredentialsService,
        );
        expect(socket).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        await module.close();
      }
    } finally {
      jest.restoreAllMocks();
    }
  });
});
