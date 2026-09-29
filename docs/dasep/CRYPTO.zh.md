# 业务敏感数据加解密（CRYPTO）

> **文档定位**：定义 DASEP **业务敏感数据**（当前是租户配置的大模型 API Key）的信封加密方案、密钥生命周期与存储表结构。落地代码为 `dasep-common/src/crypto/`。
>
> **与其它文档的关系**：本模块与**用户登录 / 鉴权完全无关**，不参与登录、不签发 token、不管理会话。租户能解密 ≠ 租户有权限改——**授权判断在 SaaS API 层，加解密只管数据本身**。
>
> **适用范围**：SaaS 侧与客户端侧**共用同一份代码**。因此本模块**零第三方依赖**，只用 `node:crypto` 内置能力，不得引入任何单机设施（OS 钥匙串 / DPAPI / 本地文件）。

---

## 0. 前提约束

1. **管理员在云端 SaaS 平台设置模型 Key**，不是在客户端机器上设置。
2. **单层密钥**：一租户一把密钥，**没有全局主密钥**。
3. **一个租户一把 DEK**，企业员工**所有机器共用**同一份模型 Key 密文。不做会话级绑定，也不做设备级绑定。
4. **一个租户可配置多个大模型**，每个模型一条独立密文记录。
5. **模型 Key 明文不持久化**，只在内存中短暂存在。
6. **租户 DEK 在客户端不落盘**：每次启动桌面版时向云端取一次，仅存于内存，进程退出即消失。不写钥匙串、不写文件、不进配置。
7. **DEK 是租户级产物**：在租户入驻时生成一次，与员工无关。新员工入职不发 DEK、不生成 DEK、换机器不换 DEK。
8. **不做会话级绑定、不做设备级绑定**。每次启动重新取 DEK 只是不落盘，取到的仍是租户那把固定的 DEK。
9. 本模块是**纯函数**：`dasep-common` 保持零 runtime 依赖，密钥全部由外部传入，本模块不读取环境变量、不读文件、不生成密钥。

---

## 1. 密钥体系

```
租户密钥 (DEK)  32 字节   租户入驻时生成，一租户一把，与员工无关
  │
  │  SaaS 侧：KMS / HSM，按 tenant_id 权威持有
  │  客户端：每次启动时取一次 → 只在内存 → 进程退出即消失
  │
  └─► 模型 Key 密文  每模型一条，DEK 加密，存该租户数据表
```

| 密钥 | 长度 | 生成方式 | 存放位置 |
|---|---|---|---|
| **租户密钥（DEK）** | 32 B | `generateDek()`，租户入驻时一次性生成 | SaaS：KMS / HSM，按 `tenant_id` 权威持有（§9 待定）<br>客户端：**仅内存，零落盘副本** |
| **模型 Key** | 变长 | 管理员在 SaaS 平台输入 | 明文只在内存；密文在 `tenant_model_key` 表 |

**约束**：

- 客户端持有的是**本租户**的 DEK，不是全局的、不含其它租户的。
- 员工能拿到 DEK 的依据是**他属于该租户**这一事实，不存在"给他个人发一把密钥"这个动作。
- **客户端不持有任何 at-rest 的 DEK 副本。** 权威副本只在 KMS 一处，不向员工机器复制 N 份。
- 密文与 DEK 无绑定关系，可自由同步、复制、备份；DEK 不得离开授权范围。

---

## 2. 信封格式

密文是**自描述**的二进制信封，头部 4 字节固定：

```
偏移  长度  含义
  0     1   version    = 0x01
  1     1   alg        = 0x01 (AES-256-GCM)
  2     1   nonceLen   = 12
  3     1   tagLen     = 16
  4    12   nonce      随机，每次加密都新生成
 16    16   authTag    GCM 认证标签
 32     n   ciphertext  长度 == 明文长度（GCM 是流式）
```

**总开销 32 字节。**

头部的作用是**算法敏捷**：换算法时新增 `alg` 值即可（`0x02` 留给国密），老密文无需重写。解析时严格校验，长度或字段不自洽直接判 `MALFORMED_ENVELOPE`，不做猜测性兼容。

### 算法选择

| 算法 | 状态 | 说明 |
|---|---|---|
| **AES-256-GCM** | ✅ **本轮唯一实现** | Node 内置，GCM 认证加密一步到位 |
| SM4-GCM | ❌ **不实现** | Node 的 `getCiphers()` 里**不存在** `sm4-gcm`（只有 `sm4`/`sm4-cbc`/`sm4-cfb`/`sm4-ctr`/`sm4-ecb`/`sm4-ofb`），实测 `createCipheriv('sm4-gcm', ...)` 抛 `Unknown cipher` |
| SM4-CTR + HMAC-SM3 | ❌ 不实现 | CTR 只保密不防篡改，手搓 AEAD 需自担 nonce 管理与 tag 常量时间比较 |

> **国密合规路径**：用 `@noble/ciphers` 或 mbedtls 绑定，**不要在 Node 主线上手搓**。届时加 `alg = 0x02` 即可，格式已为此留位。

### nonce 规则

- **固定 12 字节**（96 bit）。GCM 在 96-bit nonce 下内部是 CTR 结构、每块独立计算 GHASH，是唯一被完整分析的用法。
- **每次加密 `randomBytes(12)` 重新生成，永不复用**。这是 AES-GCM 唯一不能出的错——`(key, nonce)` 重复会泄露明文异或。
- 禁止用计数器，除非计数持久化且与密钥同生共死。随机 nonce 没有这个负担。

---

## 3. AAD：必须同时绑租户与模型

`aad`（附加认证数据）**不加密，但参与认证**。这是本方案里唯一防"密文被搬来搬去"的机制。

```
模型 Key 密文  aad = "tenant/{tenantId}/model/{modelId}"
```

| 攻击 | 只绑 tenantId | 绑 tenantId + modelId |
|---|---|---|
| 跨租户搬运 | 被 DEK 拦住 | 被 DEK + AAD 双重拦住 |
| **同租户跨模型搬运** | **静默解成功，key 串号** | `AUTH_FAILED` |

第二行是关键：同一租户所有模型共用一把 DEK，只绑租户的话，能写库的人（SQL 注入、后台误操作、运维脚本）把 A 模型的密文搬到 B 模型的行上会**解密成功且不报错**。

**约束**：

- **本模块不强制 `aad` 参数存在**（纯函数保持简单），但**业务调用方必须传**。
- SaaS 侧与客户端侧存取一律用 `tenantModelAad()` 拼装，**不要手写字符串**。

---

## 4. 实现过程

> **代码落地范围**：本节描述的是完整流程。当前仓库只有 §8 列出的**纯函数**已实现；表结构、API 端点、DEK 存取、客户端取用协议**均未实现**（`saas/api/` 仅有 Dockerfile）。

### 阶段 1 · 租户入驻

```
1. DEK = generateDek()                    // 32 字节随机，内存
2. 存入 KMS / HSM，键名 = tenant_id       // 介质待定，见 §9
3. DEK 明文出作用域即丢弃
```

**一次性动作。** 不随员工增减而重发或重新生成。客户端不参与这一步。

### 阶段 2 · 管理员设置模型 Key（云端 SaaS 平台）

```
1. 校验操作者是该租户管理员                     ← 授权在 API 层
2. DEK    = KMS.get(tenant_id)                // 按租户取，不查业务库
3. key_ct = encryptSecret(llm_key, DEK, { aad: tenantModelAad(tenantId, modelId) })
4. UPSERT tenant_model_key (tenant_id, model_id, key_ct)
5. DEK 与 llm_key 明文都不落盘、不入库、不进日志
```

**明文 Key 绝不能进日志。** 当前靠约定，日志侧需专门检查（`dasep-log` 无脱敏钩子，见 §9）。

### 阶段 3 · 员工客户端取用

**桌面版启动时（每次）** —— **一次拉一个配置包，三类模型一起**：

```
1. 登录鉴权通过
2. 向 SaaS 取本租户 DEK                      // TLS；凭租户身份鉴权
3. DEK 存入进程内存                          // 不写钥匙串、不写文件
4. 向 SaaS 取统一配置包（bundle）             // 含 LLM / Embedding / Rerank 三类模型的
                                              //   端点、模型名、协议、密文 Key，带版本号
5. 逐条解出三类模型的明文 Key                  // aad = tenantModelAad(tenantId, modelId)
6. 三类模型的全部信息（含明文 Key）写入进程内存  // 权威副本只有这一份
```

**每次请求**：

```
7. 按模型类型取内存中的明文 Key
8. 注入本次调用，用完即弃
```

**进程退出**：DEK 与三类模型的明文 Key 随进程内存一起消失，**无任何残留、无任何 at-rest 副本**。

第 2 步是**凭租户身份取**，不是"给这个人发一把密钥"。员工增减不触发任何发密钥流程。

> ⚠️ **同步入口唯一**：`dasep-local-manager` 从管控面取回配置包后发 `dasep/model-config/updated`，由 `dasep-model-router` 消费（`dasep-local-manager` 不直接依赖 L3）。**同步必须幂等且带 bundle 版本号**——否则每次取用未命中都会打云端。同步状态（上次同步时间 / bundle 版本 / 失败原因，且失败原因须区分**鉴权失效**与**网络不可达**）要对用户可见，因为内存态的代价是**模型可用性从此依赖网络**，一次静默失败会让整个会话"所有模型都不可用"而用户不知道为什么。

> ⚠️ **Rerank 缺省是合法配置**：配置包里没有 Rerank 时，检索链**跳过重排段**（退化为融合分数排序并显式提示"未启用重排"），**不是报错**。见 [`STORE-VECTOR.md §6.5`](./STORE-VECTOR.md)。

> ⚠️ **密文也不落本地缓存**：早期设想"key_ct 密文可落本地缓存"已**否决**。三类模型的权威副本一律只在内存，缓存密文会引入"本地有一份可离线解密的物料"，与本阶段零落盘的前提冲突。

### 阶段 4 · 轮换

| 轮换对象 | 影响面 | 做法 |
|---|---|---|
| **单个模型 Key** | 1 条记录 | 重新加密覆盖，无需碰 DEK |
| **租户 DEK** | 该租户全部模型 | 旧 DEK 逐条解包 → 新 DEK 重封全部 → 覆盖 KMS 条目。旧 DEK 随即对所有密文失效 |

> 轮换后客户端**无需任何配合**：内存里的旧 DEK 解不开，报 `AUTH_FAILED`；客户端重新取一次即可。由于客户端本来就不落盘（§6），不存在需要清理的残留副本。

---

## 5. 存储表结构

```sql
-- 租户模型 Key：一租户多模型。这是**唯一**与加密相关的业务表
CREATE TABLE tenant_model_key (
    tenant_id   VARCHAR(64)  NOT NULL,
    model_id    VARCHAR(64)  NOT NULL,
    key_ct      BLOB         NOT NULL,   -- 32 字节固定头 + 模型 Key 密文
    updated_at  TIMESTAMP    NOT NULL,
    PRIMARY KEY (tenant_id, model_id)
);
```

**约束**：

- **没有 `tenant_dek` 表。** 租户密钥不落业务库。
- **表里永远不出现明文列**，也不存在明文备份。
- `BLOB` 存二进制信封。目标数据库不便存二进制时，用 `encryptSecretToBase64()` / `decryptSecretFromBase64()` 存文本列，**两者产出等价格式**。

---

## 6. 信任边界

客户端在运行期间持有**本租户**的 DEK，因此：

> **运行中的客户端被完全攻破 = 该租户的全部模型 Key 泄露。其它租户不受影响。**

这是"不绑定设备/会话"的直接代价。收窄只能引入客户端级密钥（回到会话/设备绑定），本轮**明确不做**。

### DEK 零落盘

租户 DEK **在客户端没有任何 at-rest 副本**：

- 每次启动桌面版时向云端取一次，只放进程内存
- **不写** OS 钥匙串、**不写**明文文件、**不写** `config/app.json`、**不进**任何缓存目录
- 进程退出即消失

由此，租户 DEK 的权威副本**只在 KMS 一处**，不向 N 个员工机器复制 N 份。

**这样能挡住什么**：拷走硬盘、翻备份、偷笔记本、扫描盘上的配置文件、误提交进 git。攻击者在磁盘上找不到任何可用的租户密钥。

**这样挡不住什么**：以该用户身份运行的任何代码。客户端必须解密出模型 Key 并以明文发给模型厂商（`https://api.openai.com/...`），所以进程运行期间明文 Key 必然在内存中可读。**失陷的运行中端点本来就拥有全部明文，DEK 存放在哪不影响这一点。**

> 附带好处：租户 DEK 轮换后，客户端无需任何清理动作，也不存在"旧密钥残留在某台机器上"的情况。

**强制要求**：

- 取 DEK 的通道必须 TLS，SaaS 侧按租户鉴权后才给
- 客户端只解**自己所属租户**的密文（AAD 已强制绑 `tenantId`）
- **取 DEK 失败必须显式报错并阻断启动，绝不静默回落任何本地存储。** 降级必须响亮失败
- 解出的明文 Key 不进日志、不进崩溃报告、不进遥测

### 与认证凭证的处置区分

| 对象 | 存放 | 理由 |
|---|---|---|
| **租户 DEK** | 仅内存，**零落盘** | 共享业务密钥，复制即扩散。权威副本只在 KMS |
| **模型 API Key**（LLM / Embedding / Rerank） | 仅内存，**零落盘** | 与 DEK 同源同风险：同一把 DEK 解出它，攻破即得该租户全部模型调用权。本机不留副本可挡住拷硬盘、翻备份、偷笔记本 |
| **access_token** | 仅内存，从不持久化 | 短生命周期，凭据不该有 at-rest 副本 |
| **refresh_token** | **OS 钥匙串** | 价值全在"你不用它的时候"；落盘 = 登出后仍可被冒充使用 |

> 钥匙串的覆盖范围是**离线窃取**（拷硬盘、翻备份、偷笔记本），**不是本机失陷**——同用户身份运行的任何进程都能读出凭据管理器里的条目。这决定了 refresh_token 适合放钥匙串，而 DEK 与模型 Key 都不需要。

> ⚠️ **模型 Key 绝不进 DSH 凭据存储。** DSH 的凭据接缝设计是「配置只带引用、密钥每请求现取」（`llm-pi-ai` 的 `apiKeyEnv` 字段，解析为 `CredentialRef`），本地实现落 `$DSH_HOME/.credentials.yaml` **明文**。把云端统管 Key 写进去 = 在用户机器上留一份可读可拷走的明文，与 [`PLUGIN.zh.md §0.1 L-6`](./PLUGIN.zh.md)（凭证明文只在本机凭据管理器）直接冲突。正确做法是让 LLM 路由的 `apiKeyEnv` 存一个**标记串**，真 Key 走内存型 `CredentialProvider` 供给每次请求。见 [`DSH-CAPABILITY.zh.md §2.3`](./DSH-CAPABILITY.zh.md) 与 §2.8。

### 存储代码

契约在 `dasep-common`（插件只依赖这里，宿主注入实现），实现在 `dasep-storage`：

| 文件 | 职责 |
|---|---|
| `dasep-common/src/types/secret.types.ts` | `IMemorySecretStore` / `IKeychainRefreshTokenStore` / `IKeychainBackend` / `KeychainError` |
| `dasep-storage/src/secret/memory-secret-store.ts` | `MemorySecretStore`：DEK + access_token，**纯内存** |
| `dasep-storage/src/secret/keychain-refresh-token-store.ts` | `KeychainRefreshTokenStore`：**只有** refresh_token 的读写 |
| `dasep-storage/src/secret/keychain-cli-backend.ts` | `CliKeychainBackend`：三平台系统工具后端 |
| `dasep-storage/src/secret/factory.ts` | `createMemorySecretStore()` / `createKeychainRefreshTokenStore()` |

**内存存储**（DEK、access_token）同时给通用方法和具名方法——具名方法是给业务代码用的，通用方法留给后续所有"要放内存、不落盘"的新数据：

```ts
const secrets = createMemorySecretStore()

secrets.setAccessToken(at)                       // 具名
secrets.getAccessToken()
secrets.setTenantDek(dek)                        // 只接受 32 字节，早失败
secrets.getTenantDek()                           // 返回副本
secrets.set('later.thing', v)                    // 通用：后续新数据统一走这里
secrets.clearAll()                               // 登出：一次清干净
```

DEK 在 `set` 时**拷贝入**、`get` 时**拷贝出**，调用方可以放心 `dek.fill(0)` 清掉自己那份。`set('')` 与 `set(undefined)` 都按"删除"处理，避免把空令牌当有效值发出去。

**钥匙串存储刻意不提供通用接口**——它在本方案里只服务 refresh_token 一个用途，做成通用库就等于"任何东西都能进钥匙串"，§6 的区分也就没了：

```ts
const refreshBox = createKeychainRefreshTokenStore()

refreshBox.isAvailable()      // false 时宿主应提示"这台机器存不了 token"
refreshBox.backendName        // 'macos-security' | 'linux-secret-tool' | 'windows-dpapi' | 'unavailable'
await refreshBox.getRefreshToken()
await refreshBox.setRefreshToken(rt)
await refreshBox.clearRefreshToken()
```

**不降级是本类兜住的，不指望后端自觉**：每次读/写/删之前都自查 `isAvailable()`，不可用一律抛 `KeychainError('KEYCHAIN_UNAVAILABLE')`。任何"报告自己不可用却仍能返回数据"的后端都调不到。**绝不静默改写成明文文件**——那正是 Codex issue #14704 的坑（写一条 warn 日志，用户却以为自己是安全的）。

`CliKeychainBackend` 不引入原生模块，避开 `keytar` 归档后还要为每平台准备编译工具链的问题，三个平台的系统工具都是**预装**的：

| 平台 | 工具 | 底层保护 | 条目定位 |
|---|---|---|---|
| macOS | `/usr/bin/security` | Keychain | `service=~/.dasep`、`account=refresh_token` |
| Linux | `secret-tool` | libsecret / Secret Service | 同上 |
| Windows | PowerShell + DPAPI | `CurrentUser` 作用域，**本机本账号**才解得开 | 单文件，值内嵌 `service`/`account` 一起被 DPAPI 包住，读回时核对 |

三个后端都遵守两条铁律：口令走 **stdin / 环境变量**而不进 `argv`（`argv` 会出现在 `ps` 里），`spawnSync` 显式 `stdio: ['pipe','pipe','pipe']` 不继承终端（密钥不进宿主日志）。macOS 读不存在的条目用退出码 44、Linux `secret-tool` 用退出码 1，都归一成 `undefined`；删除是幂等的。Windows 侧因为 DPAPI 只能护一个值，`service`/`account` 必须跟着值一起存，读回时核对得上才算命中，避免这个文件退化成"什么都往里塞"的盲盒。

**测试**：`pnpm test:secret`。用注入的假后端验证编排，**不碰开发者机器的真实凭据库**。

---

## 7. 错误语义

| `code` | 含义 |
|---|---|
| `AUTH_FAILED` | GCM 认证失败。**错 key 与被篡改故意不可区分** |
| `MALFORMED_ENVELOPE` | 长度不足、头部字段不自洽 |
| `UNSUPPORTED_VERSION` | 头部 version 不是本实现认识的 |
| `UNSUPPORTED_ALG` | 头部 alg 不是 AES-256-GCM |
| `BAD_KEY_LENGTH` | 传入密钥不是 32 字节 |

**错 key 与篡改必须报同一个错**：能区分就等于给了攻击者一个 oracle，可拿候选密文逐个试以缩小搜索空间。

---

## 8. 落地代码

`dasep-common/src/crypto/`（零第三方依赖，`node:crypto` 内置）：

| 文件 | 职责 |
|---|---|
| `errors.ts` | `CryptoError` + `CryptoErrorCode` |
| `envelope.ts` | 信封格式常量、头部解析 |
| `aead.ts` | `generateDek` / `encryptSecret` / `decryptSecret` / base64 变体 / `inspectEnvelope` / `tenantModelAad` |
| `index.ts` | barrel |

对外 API：

```ts
generateDek(): Buffer
encryptSecret(plaintext, key, opts?): Uint8Array
decryptSecret(sealed, key, opts?): Buffer
encryptSecretToBase64(plaintext, key, opts?): string
decryptSecretFromBase64(b64, key, opts?): Buffer
inspectEnvelope(sealed): { version, alg, nonceLen, tagLen, ciphertextLen }
tenantModelAad(tenantId, modelId): string
```

密钥参数只接受 `Buffer` / `Uint8Array` 且**必须 32 字节**，**不接受字符串**——把口令当密钥传进来是安全反模式。

**未实现**（均属宿主侧，不在本模块范围）：DEK 存 KMS、客户端启动时取 DEK 的协议、API 端点。

**测试**：`pnpm test:crypto`（含信封逐字段解剖的诊断输出）、`pnpm test:secret`。

---

## 9. 待定 / 已知缺口

- **租户密钥在 SaaS 侧的存储介质未定**：倾向 KMS / HSM 按 `tenant_id` 取（业务库一条密钥都不落），备选是业务库存密文 + 服务端主密钥包着。两种主密钥都绝不到客户端。
- **客户端本地密文缓存**的具体位置与失效策略。密文本身无害，但需考虑明文 Key 不因缓存路径写错而落盘。
- **「取 DEK 失败就阻断启动」的产品决策**：`AUTH_FAILED` 时应报"租户密钥已轮换，请重启"还是自动重取一次。UX 取舍待定。
- **Windows 侧目前是 DPAPI 而非 Credential Manager 本身**：系统没有通用凭据的读写命令行工具（`cmdkey` 只管网络凭据且读不回来），DPAPI `CurrentUser` 作用域的保护强度与之等价，且不引原生依赖。代价是它绑**本机本账号**——换机器或换 Windows 账号读不出来，届时需重新登录。若日后确有跨机保留需求，得换原生库。
- **Linux 无 libsecret 环境**（无 GNOME Keyring / KWallet / headless）：`secret-tool` 缺失即 `KEYCHAIN_UNAVAILABLE`，需要用户装 secret-tool 或显式选"本次登录不记住我"。**不允许静默降级。**
- **`tenantModelAad()` 是字符串拼接**，若 `modelId` 可被用户控制且含 `/` 可构造出碰撞串，从另一方向绕过 §3 的绑定。建议改长度前缀或分隔符转义。
- 密钥清零：JS 引擎不保证 `Buffer` 归零（GC 会复制缓冲），只能尽力而为。
- 日志脱敏：`dasep-log` 没有按 key 名脱敏的钩子，明文 Key 进日志靠约定挡。
- SM4 / 国密合规路径。
