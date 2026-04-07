import axios, { AxiosInstance } from 'axios';
import fs from 'fs/promises';
import path from 'path';

type KeycloakExportConfig = {
  issuerUrl: string;
  clientId: string;
  clientSecret: string;
  realm?: string;
  outputDir?: string;
  usersPageSize?: number;
};

type KeycloakUser = {
  id: string;
  username?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  enabled?: boolean;
  [key: string]: any;
};

class KeycloakRealmExporter {
  private issuerUrl: string;
  private clientId: string;
  private clientSecret: string;
  private realm?: string;
  private outputDir: string;
  private usersPageSize: number;

  constructor(config: KeycloakExportConfig) {
    this.issuerUrl = config.issuerUrl.replace(/\/$/, '');
    this.clientId = config.clientId;
    this.clientSecret = config.clientSecret;
    this.realm = config.realm;
    this.outputDir = config.outputDir || './exports';
    this.usersPageSize = config.usersPageSize || 100;
  }

  private getRealmFromIssuer(): string {
    const match = this.issuerUrl.match(/\/realms\/([^/]+)$/);
    if (!match) {
      throw new Error(`Invalid issuer URL: ${this.issuerUrl}`);
    }
    return match[1];
  }

  private getRealm(): string {
    return this.realm || this.getRealmFromIssuer();
  }

  private getBaseUrl(): string {
    return this.issuerUrl.replace(/\/realms\/[^/]+$/, '');
  }

  private getTokenUrl(): string {
    return `${this.issuerUrl}/protocol/openid-connect/token`;
  }

  private getAdminBaseUrl(): string {
    return `${this.getBaseUrl()}/admin/realms/${this.getRealm()}`;
  }

  private async getAdminToken(): Promise<string> {
    const params = new URLSearchParams();
    params.append('grant_type', 'client_credentials');
    params.append('client_id', this.clientId);
    params.append('client_secret', this.clientSecret);

    const response = await axios.post(this.getTokenUrl(), params.toString(), {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    });

    return response.data.access_token;
  }

  private async getClient(): Promise<AxiosInstance> {
    const token = await this.getAdminToken();

    return axios.create({
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      timeout: 30000,
    });
  }

  private async fetchAllUsers(client: AxiosInstance): Promise<KeycloakUser[]> {
    const users: KeycloakUser[] = [];
    let first = 0;

    while (true) {
      const response = await client.get(
        `${this.getAdminBaseUrl()}/users?first=${first}&max=${this.usersPageSize}`
      );

      const batch = response.data as KeycloakUser[];

      if (!batch.length) break;

      users.push(...batch);

      if (batch.length < this.usersPageSize) break;

      first += this.usersPageSize;
    }

    return users;
  }

  private async enrichUsers(client: AxiosInstance, users: KeycloakUser[]) {
    const enrichedUsers = await Promise.all(
      users.map(async (user) => {
        const userId = user.id;

        const [
          realmRolesRes,
          groupsRes,
          sessionsRes,
          federatedIdentitiesRes,
        ] = await Promise.allSettled([
          client.get(
            `${this.getAdminBaseUrl()}/users/${userId}/role-mappings/realm`
          ),
          client.get(`${this.getAdminBaseUrl()}/users/${userId}/groups`),
          client.get(`${this.getAdminBaseUrl()}/users/${userId}/sessions`),
          client.get(
            `${this.getAdminBaseUrl()}/users/${userId}/federated-identity`
          ),
        ]);

        return {
          ...user,
          realmRoles:
            realmRolesRes.status === 'fulfilled' ? realmRolesRes.value.data : [],
          groups:
            groupsRes.status === 'fulfilled' ? groupsRes.value.data : [],
          sessions:
            sessionsRes.status === 'fulfilled' ? sessionsRes.value.data : [],
          federatedIdentities:
            federatedIdentitiesRes.status === 'fulfilled'
              ? federatedIdentitiesRes.value.data
              : [],
        };
      })
    );

    return enrichedUsers;
  }

  async exportRealm() {
    console.log('🔐 Getting admin token...');
    const client = await this.getClient();

    console.log(`📦 Exporting realm: ${this.getRealm()}`);

    const [
      realmInfoRes,
      rolesRes,
      groupsRes,
      clientsRes,
      clientScopesRes,
      identityProvidersRes,
      authFlowsRes,
      requiredActionsRes,
      eventsConfigRes,
      users,
    ] = await Promise.all([
      client.get(`${this.getAdminBaseUrl()}`),
      client.get(`${this.getAdminBaseUrl()}/roles`),
      client.get(`${this.getAdminBaseUrl()}/groups`),
      client.get(`${this.getAdminBaseUrl()}/clients`),
      client.get(`${this.getAdminBaseUrl()}/client-scopes`),
      client.get(`${this.getAdminBaseUrl()}/identity-provider/instances`),
      client.get(`${this.getAdminBaseUrl()}/authentication/flows`),
      client.get(`${this.getAdminBaseUrl()}/authentication/required-actions`),
      client.get(`${this.getAdminBaseUrl()}/events/config`),
      this.fetchAllUsers(client),
    ]);

    console.log(`👤 Found ${users.length} users. Enriching user data...`);

    const enrichedUsers = await this.enrichUsers(client, users);

    const snapshot = {
      exportedAt: new Date().toISOString(),
      realm: this.getRealm(),
      issuerUrl: this.issuerUrl,
      data: {
        realmInfo: realmInfoRes.data,
        roles: rolesRes.data,
        groups: groupsRes.data,
        clients: clientsRes.data,
        clientScopes: clientScopesRes.data,
        identityProviders: identityProvidersRes.data,
        authenticationFlows: authFlowsRes.data,
        requiredActions: requiredActionsRes.data,
        eventsConfig: eventsConfigRes.data,
        users: enrichedUsers,
      },
      stats: {
        roles: Array.isArray(rolesRes.data) ? rolesRes.data.length : 0,
        groups: Array.isArray(groupsRes.data) ? groupsRes.data.length : 0,
        clients: Array.isArray(clientsRes.data) ? clientsRes.data.length : 0,
        clientScopes: Array.isArray(clientScopesRes.data)
          ? clientScopesRes.data.length
          : 0,
        identityProviders: Array.isArray(identityProvidersRes.data)
          ? identityProvidersRes.data.length
          : 0,
        authenticationFlows: Array.isArray(authFlowsRes.data)
          ? authFlowsRes.data.length
          : 0,
        requiredActions: Array.isArray(requiredActionsRes.data)
          ? requiredActionsRes.data.length
          : 0,
        users: enrichedUsers.length,
      },
    };

    await fs.mkdir(this.outputDir, { recursive: true });

    const filePath = path.join(
      this.outputDir,
      `keycloak-realm-${this.getRealm()}-${Date.now()}.json`
    );

    await fs.writeFile(filePath, JSON.stringify(snapshot, null, 2), 'utf-8');

    console.log(`✅ Realm export complete`);
    console.log(`📁 File saved to: ${filePath}`);

    return { filePath, snapshot };
  }
}

// ----------------------
// CLI entry
// ----------------------

async function main() {
  const issuerUrl = process.env.KEYCLOAK_ISSUER_URL;
  const clientId = process.env.KEYCLOAK_CLIENT_ID;
  const clientSecret = process.env.KEYCLOAK_CLIENT_SECRET;
  const realm = process.env.KEYCLOAK_REALM;
  const outputDir = process.env.KEYCLOAK_EXPORT_DIR || './exports';

  if (!issuerUrl || !clientId || !clientSecret) {
    throw new Error(`
Missing required env vars.

Required:
- KEYCLOAK_ISSUER_URL
- KEYCLOAK_CLIENT_ID
- KEYCLOAK_CLIENT_SECRET

Optional:
- KEYCLOAK_REALM
- KEYCLOAK_EXPORT_DIR
    `);
  }

  const exporter = new KeycloakRealmExporter({
    issuerUrl,
    clientId,
    clientSecret,
    realm,
    outputDir,
    usersPageSize: 100,
  });

  await exporter.exportRealm();
}

main().catch((error) => {
  console.error('❌ Export failed');
  console.error(error?.response?.data || error.message || error);
  process.exit(1);
});