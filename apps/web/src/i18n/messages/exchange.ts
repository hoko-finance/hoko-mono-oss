import type { Messages } from './types';

/**
 * Exchange connections: the API Key binding wizard, the API management page,
 * connection problem notices, signup redirect, deposit.
 * Keys are flat slugs prefixed `exchange-`; reasoning in i18n/index.ts.
 */
export const exchange = {
  // —— Connection status / problem notices ——
  'exchange-dismiss': { zh: '关闭提示', en: 'Dismiss' },
  'exchange-ip-not-allowlisted': { zh: 'IP 未加白', en: 'IP not allowlisted' },
  'exchange-key-no-longer-valid': {
    zh: 'Key 已失效',
    en: 'Key no longer valid',
  },
  'exchange-reads-not-supported-yet': {
    zh: '暂不支持读取',
    en: 'Reads not supported yet',
  },
  'exchange-temporarily-unreachable': {
    zh: '暂时不可达',
    en: 'Temporarily unreachable',
  },
  'exchange-failed-load-connected-accounts': {
    zh: '加载已绑定账户失败',
    en: 'Failed to load connected accounts',
  },
  'exchange-failed-load-connection-options': {
    zh: '加载绑定能力失败',
    en: 'Failed to load connection options',
  },
  'exchange-failed-check-orders-positions-flight': {
    zh: '盘点在途数据失败',
    en: 'Failed to check for orders and positions in flight',
  },
  'exchange-failed-disconnect': { zh: '解绑失败', en: 'Failed to disconnect' },
  'exchange-failed-disconnect-please-try-again-shortly': {
    zh: '解绑失败，请稍后重试',
    en: 'Failed to disconnect, please try again shortly',
  },
  'exchange-failed-load-balances': {
    zh: '加载资产失败',
    en: 'Failed to load balances',
  },
  'exchange-failed-load-positions': {
    zh: '加载持仓失败',
    en: 'Failed to load positions',
  },
  'exchange-names-balance-read-failed-ip-not': {
    zh: '{names} 资产读取失败：IP 不在白名单',
    en: '{names}: balance read failed — IP not allowlisted',
  },
  'exchange-names-rejected-balance-request-requests-egress': {
    zh: '{names}拒绝了资产查询请求——本次请求的出口 IP 不在该 API Key 的白名单内，总资产因此不含这 {count} 个账户。',
    en: "{names} rejected the balance request: this request's egress IP is not on that API key's allowlist, so total equity excludes these {count} accounts.",
  },
  'exchange-names-rejected-balance-request-requests-egress-ip': {
    zh: '{names}拒绝了资产查询请求——本次请求的出口 IP 不在该 API Key 的白名单内，总资产因此不含这个账户。',
    en: "{names} rejected the balance request: this request's egress IP is not on that API key's allowlist, so total equity excludes this account.",
  },
  'exchange-add-measured-egress-ips-below-allowlist': {
    zh: '把下面实测的出口 IP 加入白名单后即可恢复：',
    en: 'Add the measured egress IPs below to the allowlist to restore it:',
  },
  'exchange-note-proxy-vpn-running-tun-mode': {
    zh: '注意：开着代理 / VPN（TUN 模式）时，实际出口是代理节点的 IP，与浏览器查到的本机 IP 并不一致。',
    en: "Note: with a proxy or VPN running (TUN mode), the real egress is the proxy node's IP, which is not the local IP your browser reports.",
  },
  'exchange-added-retry': { zh: '加好了，重试', en: 'Added — retry' },
  'exchange-exchange-api': { zh: '交易所 API 管理 →', en: 'Exchange API →' },
  'exchange-reconnect': { zh: '去重新绑定 →', en: 'Reconnect →' },
  'exchange-exchanges-private-endpoints-still-being-integrated': {
    zh: '该交易所的私有接口还在接入中，绑定不受影响，但资产暂不计入总额。',
    en: "This exchange's private endpoints are still being integrated. Connecting still works, but its balances are not counted toward your total yet.",
  },

  // —— Signup redirect ——
  'exchange-here': { zh: '点这里', en: 'here' },
  'exchange-back-dashboard': { zh: '返回工作台 →', en: 'Back to dashboard →' },

  // —— API management page ——
  'exchange-openorders-open-order': {
    zh: '{openOrders} 笔未成交委托',
    en: '{openOrders} open order(s)',
  },
  'exchange-positions-position': {
    zh: '{positions} 个持仓',
    en: '{positions} position(s)',
  },
  'exchange-connect-reconnect-permission-checks': {
    zh: '绑定/重新绑定、权限检测',
    en: 'Connect, reconnect, permission checks',
  },
  'exchange-could-not-load-connection-status-everything': {
    zh: '已绑定状态加载失败，以下按未绑定展示',
    en: 'Could not load connection status; everything below is shown as not connected',
  },
  'exchange-reconnect-action': { zh: '重新绑定', en: 'Reconnect' },
  'exchange-connect-api': { zh: '绑定 API', en: 'Connect API' },
  'exchange-disconnect': { zh: '解绑', en: 'Disconnect' },
  'exchange-disconnecting': { zh: '解绑中…', en: 'Disconnecting…' },
  'exchange-disconnect-confirm': { zh: '确定解绑', en: 'Disconnect' },
  'exchange-keys-withdrawal-permission-always-refused-so': {
    zh: '带提现权限的 Key 一律拒绝绑定，谁都无法用它转走你的资产',
    en: 'Keys with withdrawal permission are always refused, so nobody can move your assets with it',
  },
  'exchange-api-keys-stored-strongly-encrypted': {
    zh: 'API Key 强加密存储',
    en: 'API keys are stored strongly encrypted',
  },
  'exchange-disconnect-any-time-key-destroyed-disconnect': {
    zh: '随时可一键解绑，解绑即销毁',
    en: 'Disconnect at any time — the key is destroyed on disconnect',
  },
  'exchange-disconnecting-immediately-destroys-stored-api-key': {
    zh: '解绑后将立即销毁已保存的 API Key 密文，Hoko 不再同步该交易所的资产、持仓与委托。 此操作不可撤销，需要时可重新绑定。',
    en: "Disconnecting immediately destroys the stored API key ciphertext, and Hoko stops syncing that exchange's balances, positions and orders. This cannot be undone, but you can reconnect whenever you like.",
  },
  'exchange-account-still-has-v1-name-after': {
    zh: '该账户在{name}还有 {v1}。解绑后它们',
    en: 'This account still has {v1} on {name}. After disconnecting, they',
  },

  // —— Binding wizard ——
  'exchange-connect-api-key-3-steps': {
    zh: 'API Key 绑定引导 · 3 步向导',
    en: 'Connect an API key · 3 steps',
  },
  // Small-screen title: the step bar is hidden, so no "3 步" (3 steps)
  'exchange-connect-api-key': {
    zh: 'API Key 绑定引导',
    en: 'Connect an API key',
  },
  'exchange-pick-exchange': { zh: '选择交易所', en: 'Pick an exchange' },
  'exchange-create-enter-api-key': {
    zh: '创建并填入 API Key',
    en: 'Create and enter the API key',
  },
  'exchange-finish': { zh: '完成绑定', en: 'Finish' },
  'exchange-next': { zh: '下一步', en: 'Next' },
  'exchange-back-pick-different-exchange': {
    zh: '上一步：重新选择交易所',
    en: 'Back: pick a different exchange',
  },
  'exchange-put-every-ip-above-allowlist-when': {
    zh: '创建 Key 时把上面几个 IP 全部填入白名单（少填任何一个都会导致部分功能失败），即使 Key 泄露他人也无法调用。',
    en: 'Put every IP above on the allowlist when you create the key (leaving any one out will break some features). Even if the key leaks, nobody else can use it.',
  },
  'exchange-put-ip-allowlist-when-create-key': {
    zh: '创建 Key 时把这个 IP 填入白名单，即使 Key 泄露他人也无法调用。',
    en: 'Put this IP on the allowlist when you create the key. Even if the key leaks, nobody else can use it.',
  },
  'exchange-api-keys-stored-strongly-encrypted-disconnect': {
    zh: 'API Key 强加密存储 · 随时可一键解绑，解绑即销毁',
    en: 'API keys are stored strongly encrypted · disconnect at any time, and the key is destroyed',
  },
  'exchange-all-fixed-egress-ips-below': {
    zh: '以下全部固定出栈 IP',
    en: 'All of the fixed egress IPs below',
  },
  'exchange-fixed-egress-ip': { zh: '固定出栈 IP', en: 'Fixed egress IP' },
  'exchange-copied-ip': { zh: '已复制 {ip}', en: 'Copied {ip}' },
  'exchange-copy-ip': { zh: '复制 {ip}', en: 'Copy {ip}' },
  'exchange-hide-label': { zh: '隐藏 {label}', en: 'Hide {label}' },
  'exchange-show-label': { zh: '显示 {label}', en: 'Show {label}' },
  'exchange-masked-secret': { zh: '＊＊＊＊＊', en: '•••••' },
  'exchange-passphrase': { zh: '、Passphrase', en: ' and passphrase' },

  // Permission check table
  'exchange-permission-check': { zh: '权限检测', en: 'Permission check' },
  'exchange-checking': { zh: '检测中…', en: 'Checking…' },
  'exchange-checking-permissions': {
    zh: '检测权限中...',
    en: 'Checking permissions…',
  },
  'exchange-check-connect': { zh: '检测并绑定', en: 'Check and connect' },
  'exchange-check-failed': { zh: '检测失败', en: 'Check failed' },
  'exchange-check-failed-please-try-again-shortly': {
    zh: '检测失败，请稍后重试',
    en: 'Check failed, please try again shortly',
  },
  'exchange-read-balances-positions-orders': {
    zh: '读取（资产/仓位/订单）',
    en: 'Read (balances / positions / orders)',
  },
  'exchange-required': { zh: '需开启', en: 'Required' },
  'exchange-enabled': { zh: '✓ 已开启', en: '✓ Enabled' },
  'exchange-not-enabled': { zh: '✗ 未开启', en: '✗ Not enabled' },
  'exchange-trade-place-cancel-orders': {
    zh: '交易（下单/撤单）',
    en: 'Trade (place / cancel orders)',
  },
  'exchange-not-enabled-read-only-cannot-place': {
    zh: '⚠ 未开启（仅可读，无法下单）',
    en: '⚠ Not enabled (read-only — you cannot place orders)',
  },
  'exchange-account-settings-leverage': {
    zh: '账户设置（调杠杆）',
    en: 'Account settings (leverage)',
  },
  'exchange-required-perps': { zh: '永续需开启', en: 'Required for perps' },
  'exchange-not-enabled-orders-work-but-leverage': {
    zh: '⚠ 未开启（可下单，但无法调整杠杆）',
    en: '⚠ Not enabled (orders work, but leverage cannot be changed)',
  },
  'exchange-withdrawal': { zh: '提现', en: 'Withdrawal' },
  'exchange-must-off': { zh: '必须关闭', en: 'Must be off' },
  'exchange-enabled-connection-blocked': {
    zh: '✗ 已开启（阻断绑定）',
    en: '✗ Enabled (connection blocked)',
  },
  'exchange-contains-unrecognized-permissions-v0': {
    zh: '✗ 含未知权限：{v0}',
    en: '✗ Contains unrecognized permissions: {v0}',
  },
  'exchange-off-including-internal-transfers': {
    zh: '✓ 未开启（含账户内划转）',
    en: '✓ Off (including internal transfers)',
  },
  'exchange-off-safe': { zh: '✓ 未开启（安全）', en: '✓ Off (safe)' },
  'exchange-ip-allowlist': { zh: 'IP 白名单', en: 'IP allowlist' },
  'exchange-recommended': { zh: '建议配置', en: 'Recommended' },
  'exchange-missing-v0-connection-blocked': {
    zh: '✗ 缺少 {v0}（阻断绑定）',
    en: '✗ Missing {v0} (connection blocked)',
  },
  'exchange-configured': { zh: '✓ 已配置', en: '✓ Configured' },
  'exchange-not-configured-recommended': {
    zh: '⚠ 未配置（建议配置）',
    en: '⚠ Not configured (recommended)',
  },
  'exchange-account-type': { zh: '账户类型', en: 'Account type' },
  'exchange-sub-account-recommended': {
    zh: '建议子账户',
    en: 'Sub-account recommended',
  },
  'exchange-sub-account-assets-isolated-from-main': {
    zh: '✓ 子账户（与主账户资产隔离）',
    en: '✓ Sub-account (assets isolated from the main account)',
  },
  'exchange-main-account-sub-account-recommended': {
    zh: '⚠ 主账户（建议改用子账户）',
    en: '⚠ Main account (a sub-account is recommended)',
  },
  'exchange-read-only': { zh: '只读', en: 'Read-only' },
  'exchange-trade': { zh: '交易', en: 'Trade' },
  'exchange-no-permissions': { zh: '无权限', en: 'No permissions' },
  'exchange-read-trade': { zh: '读取 + 交易', en: 'Read + trade' },
  'exchange-sub-account': { zh: '子账户', en: 'Sub-account' },

  // Wizard status hints
  'exchange-fill-required-fields-left-then-hit': {
    zh: '填写完左侧必填项后，点击「检测并绑定」',
    en: 'Fill in the required fields on the left, then hit “Check and connect”',
  },
  'exchange-verifying-keys-permissions-exchange': {
    zh: '正在向交易所校验 Key 权限…',
    en: "Verifying the key's permissions with the exchange…",
  },
  'exchange-check-passed-connected': {
    zh: '检测通过，绑定完成',
    en: 'Check passed — connected',
  },
  'exchange-check-did-not-pass-follow-guidance': {
    zh: '检测未通过，请按下方指引处理后重新填写',
    en: 'The check did not pass. Follow the guidance below, then enter the key again.',
  },
  'exchange-invalid-key-check-enter-again': {
    zh: 'Key 无效，请核对后重新填写',
    en: 'Invalid key — check it and enter it again',
  },
  'exchange-invalid-key': { zh: 'Key 无效', en: 'Invalid key' },
  'exchange-requests-ip-not-keys-allowlist': {
    zh: '请求 IP 不在该 Key 的白名单内',
    en: "This request's IP is not on the key's allowlist",
  },
  'exchange-ip-not-allowlist': {
    zh: 'IP 不在白名单',
    en: 'IP not on the allowlist',
  },
  'exchange-hokos-egress-ip-missing-from-allowlist': {
    zh: 'IP 白名单缺少 Hoko 出口 IP',
    en: "Hoko's egress IP is missing from the allowlist",
  },
  'exchange-key-belongs-live-environment-clear-demo': {
    zh: '该 Key 属于实盘环境，请取消勾选模拟盘后重试',
    en: 'This key belongs to the live environment — clear the demo checkbox and try again',
  },
  'exchange-key-belongs-demo-environment-tick-demo': {
    zh: '该 Key 属于模拟盘环境，请勾选模拟盘后重试',
    en: 'This key belongs to the demo environment — tick the demo checkbox and try again',
  },
  'exchange-key-belongs-demo-environment-only-live': {
    zh: '该 Key 属于模拟盘环境，仅支持绑定实盘 Key',
    en: 'This key belongs to the demo environment — only live keys can be connected',
  },
  'exchange-key-does-not-match-selected-environment': {
    zh: 'Key 与所选环境不匹配',
    en: 'Key does not match the selected environment',
  },
  'exchange-withdrawal-permission-detected': {
    zh: '检测到提现权限',
    en: 'Withdrawal permission detected',
  },
  'exchange-unrecognized-permissions-detected': {
    zh: '检测到无法识别的权限',
    en: 'Unrecognized permissions detected',
  },
  'exchange-moment-actually-fires': {
    zh: '真正触发的那一刻',
    en: 'the moment it actually fires',
  },
  'exchange-how-configure-ip-allowlist': {
    zh: '如何配置 IP 白名单 →',
    en: 'How to configure the IP allowlist →',
  },
  'exchange-how-change-key-permissions': {
    zh: '如何调整 Key 权限 →',
    en: 'How to change key permissions →',
  },
  'exchange-add-each-measured-egress-ips-below': {
    zh: '请把下方实测的出口 IP 逐个加入白名单后重试：',
    en: 'Add each of the measured egress IPs below to the allowlist, then try again:',
  },
  'exchange-note-if-machine-running-proxy-vpn': {
    zh: '注意：若本机开着代理 / VPN（TUN 模式），实际出口是代理节点的 IP，与浏览器查到的本机 IP 并不一致。',
    en: "Note: if this machine is running a proxy or VPN (TUN mode), the real egress is the proxy node's IP, which is not the local IP your browser reports.",
  },

  // Per-exchange input instructions
  'exchange-okx-passphrase-8-32-characters-must': {
    zh: 'OKX Passphrase 为 8-32 位，需同时包含大写字母、小写字母、数字和符号（如 ! @ # $ %）',
    en: 'The OKX passphrase is 8–32 characters and must contain an uppercase letter, a lowercase letter, a digit and a symbol (such as ! @ # $ %).',
  },
  'exchange-bitget-passphrase-8-32-letters-digits': {
    zh: 'Bitget Passphrase 为 8-32 位英文字母或数字',
    en: 'The Bitget passphrase is 8–32 letters or digits.',
  },
  'exchange-create-key-under-account-api-deribit': {
    zh: '在 Deribit「Account → API」新建 Key，每个权限分组各有一个 none / read / read_write 下拉框，按下面三条选；建议在子账户下创建，与主账户资产隔离、风险更小',
    en: 'Create a key under Account → API on Deribit. Each permission group has its own none / read / read_write dropdown — set them as below. Creating it under a sub-account is recommended: assets stay isolated from the main account, which is safer.',
  },
  'exchange-choose-read-balances-positions-read-through': {
    zh: '选「read」。读取账户资产与持仓靠它，选 none 会读不到余额。',
    en: 'Choose “read”. Balances and positions are read through it; with “none” no balance can be read.',
  },
  'exchange-choose-read-write-read-still-connects': {
    zh: '选「read_write」。选「read」也能绑定，但只能看委托与成交，无法下单、撤单。',
    en: 'Choose “read_write”. “read” still connects, but you would only see orders and fills — no placing or canceling.',
  },
  'exchange-every-other-group': { zh: '其余分组', en: 'Every other group' },
  'exchange-leave-wallet-block-trade-rest-none': {
    zh: 'Wallet、Block Trade 等全部保持「none」，尤其不要给 Wallet 读写权限（含提币）。',
    en: 'Leave Wallet, Block Trade and the rest on “none” — above all do not grant Wallet read/write, which includes withdrawals.',
  },
  'exchange-only-unified-account-mode-supported-upgrade': {
    zh: '当前仅支持「统一账户」模式，经典账户请先在 Bitget 升级后再创建 Key；在「API 管理」创建，权限按下面两步勾选；建议在子账户下创建，与主账户资产隔离、风险更小',
    en: 'Only Unified Account mode is supported — upgrade a classic account on Bitget first. Create the key under API Management and set the two permissions below. Creating it under a sub-account is recommended: assets stay isolated from the main account, which is safer.',
  },
  'exchange-permissions': { zh: '权限设置', en: 'Permissions' },
  'exchange-choose-read-write-read-only-still': {
    zh: '选「读写权限」。选「只读权限」也能绑定，但只能看资产与仓位，无法下单、撤单。',
    en: 'Choose “Read/Write”. “Read-only” still connects, but you would only see balances and positions — no placing or canceling.',
  },
  'exchange-business-type': { zh: '业务类型', en: 'Business type' },
  'exchange-tick-only-manage-trade-under-unified': {
    zh: '只勾「统一账户」下的「管理」+「交易」两项，不要勾「全选」。',
    en: 'Tick only “Manage” and “Trade” under Unified Account — do not use “Select all”.',
  },

  // Demo trading / live
  'exchange-test-environment-api-key-test-deribit': {
    zh: '这是 Test 环境 API Key（test.deribit.com）',
    en: 'This is a Test-environment API key (test.deribit.com)',
  },
  'exchange-demo-api-key-name-demo-trading': {
    zh: '这是模拟盘 API Key（{name} 模拟交易 / Demo Trading）',
    en: 'This is a demo API key ({name} Demo Trading)',
  },
  'exchange-test-environment': { zh: 'Test 环境', en: 'Test environment' },
  'exchange-demo-balances-orders-simulated-once-connected': {
    zh: '模拟盘的资产与订单均为模拟数据，绑定后将以「模拟盘」标识展示，与实盘账户隔离。',
    en: 'Demo balances and orders are simulated. Once connected they are labeled “Demo” and kept separate from live accounts.',
  },
  'exchange-live-account-already-connected-so-can': {
    zh: '已绑定实盘账户，只能换绑同为实盘的 Key。如需改用 ',
    en: 'A live account is already connected, so it can only be replaced by another live key. To switch to ',
  },
  'exchange-clear-demo-checkbox-check-again': {
    zh: '取消勾选模拟盘并重新检测',
    en: 'Clear the demo checkbox and check again',
  },
  'exchange-tick-demo-checkbox-check-again': {
    zh: '勾选模拟盘并重新检测',
    en: 'Tick the demo checkbox and check again',
  },
  'exchange-switch-live-account': {
    zh: '切换到实盘账户？',
    en: 'Switch to a live account?',
  },
  'exchange-connect-live-account': {
    zh: '确认绑定实盘',
    en: 'Connect the live account',
  },
  'exchange-current-account-still-has-open-orders': {
    zh: '当前账户还有未处理的委托或仓位',
    en: 'The current account still has open orders or positions',
  },
  'exchange-if-key-created-live-www-deribit': {
    zh: ' 若这组 Key 创建于实盘（www.deribit.com），请取消勾选 Test 环境后重试。',
    en: ' If this key was created on live (www.deribit.com), clear the Test environment checkbox and try again.',
  },
  'exchange-live-account-already-connected-so-only': {
    zh: ' 已绑定实盘账户，只能换绑实盘（www.deribit.com）创建的 Key；Test 环境 Key 需先解绑当前实盘账户。',
    en: ' A live account is already connected, so only a key created on live (www.deribit.com) can replace it. To use a Test-environment key, disconnect the live account first.',
  },
  'exchange-only-keys-created-live-www-deribit': {
    zh: ' 本平台仅支持绑定实盘（www.deribit.com）创建的 Key，Test 环境 Key 无法绑定。',
    en: ' Only keys created on live (www.deribit.com) can be connected here — Test-environment keys cannot.',
  },
  'exchange-if-key-created-test-environment-test': {
    zh: ' 若这组 Key 创建于 Test 环境（test.deribit.com），请勾选上方「这是 Test 环境 API Key」后重试。',
    en: ' If this key was created in the Test environment (test.deribit.com), tick “This is a Test-environment API key” above and try again.',
  },

  // Server-side reasons for binding failure
  'exchange-exchange-requires-passphrase-please-fill': {
    zh: '该交易所需要 Passphrase，请补充填写',
    en: 'This exchange requires a passphrase — please fill it in',
  },
  'exchange-connecting-exchange-not-available-yet-okx': {
    zh: '该交易所绑定暂未开放（当前支持 OKX）',
    en: 'Connecting this exchange is not available yet (OKX is supported today)',
  },
  'exchange-exchange-temporarily-unreachable-please-try-again': {
    zh: '交易所暂时不可达，请稍后重试',
    en: 'The exchange is temporarily unreachable, please try again shortly',
  },
  'exchange-keys-ip-allowlist-missing-hokos-egress': {
    zh: '该 Key 的 IP 白名单里缺少 Hoko 的出口 IP，已阻断绑定。请把绑定页展示的 IP 全部加入白名单后重试。',
    en: "This key's IP allowlist is missing Hoko's egress IPs, so connecting was blocked. Add every IP shown on the connect page to the allowlist and try again.",
  },
  'exchange-classic-account-api-key-which-not': {
    zh: '这是经典账户的 API Key，暂不支持。请在 Bitget 把账户升级为「统一账户」后，重新创建 API Key 再绑定。',
    en: 'This is a classic-account API key, which is not supported yet. Upgrade the account to Unified Account on Bitget, create a new API key and connect that.',
  },
  'exchange-environment-has-no-credential-master-key': {
    zh: '当前环境未配置凭证加密主密钥，实盘 API Key 拒绝落库。请在服务端 .env 配置 CREDENTIALS_MASTER_KEY，或改用模拟盘 Key。',
    en: 'This environment has no credential master key configured, so live API keys are refused. Set CREDENTIALS_MASTER_KEY in the server .env, or use a demo key instead.',
  },
  'exchange-demo-accounts-not-available-account-please': {
    zh: '模拟盘绑定未对该账号开放，请绑定实盘 API Key。',
    en: 'Demo accounts are not available for this account — please connect a live API key.',
  },
  'exchange-master-account-api-key-belongs-one': {
    zh: '该 API Key 所属的母账户（或其名下子账户）已绑定在其他 Hoko 账号上。同一母账户只能绑定在一个 Hoko 账号，请先在原账号解绑，或换用其他母账户的 API Key。',
    en: 'The master account this API key belongs to (or one of its sub-accounts) is already connected to another Hoko account. A master account can only be connected to one Hoko account — disconnect it there first, or use an API key from a different master account.',
  },
  'exchange-exchange-already-has-live-account-connected': {
    zh: '该交易所已绑定实盘账户，不能改绑模拟盘 Key（真实委托与仓位会失去正确口径）。如需改用模拟盘，请先在「交易所 API 管理」解绑实盘账户。',
    en: 'This exchange already has a live account connected and cannot be switched to a demo key — real orders and positions would lose their basis. To use demo, disconnect the live account under Exchange API first.',
  },

  'exchange-reconnecting-same-account-same-uid-replaces': {
    zh: '重新绑定同一账户（UID 相同）会替换上方 Key；填入其他账户的 Key 则新增一条连接',
    en: 'Reconnecting the same account (same UID) replaces the key above; entering a key for a different account adds another connection.',
  },
  'exchange-only-one-api-key-per-exchange': {
    zh: '每个交易所暂只支持绑定一个 API Key，重新绑定会替换上方 Key',
    en: 'Only one API key per exchange is supported for now — reconnecting replaces the key above.',
  },
  'exchange-go-dashboard': { zh: '前往工作台', en: 'Go to the dashboard' },
  'exchange-connect-another-exchange': {
    zh: '继续绑定其他交易所',
    en: 'Connect another exchange',
  },
  'exchange-got': { zh: '知道了', en: 'Got it' },

  // —— Deposit ——
  'exchange-fiat-ramp': { zh: '法币入金 On-ramp', en: 'Fiat on-ramp' },
  'exchange-aggregated-third-party-quotes-payment-delivery': {
    zh: '第三方通道聚合报价 → 跳转支付 → 到账指引',
    en: 'Aggregated third-party quotes → payment → delivery instructions',
  },
  'exchange-buy-crypto-fiat': { zh: '法币买币', en: 'Buy crypto with fiat' },
  'exchange-chain-deposit': { zh: '链上充值', en: 'On-chain deposit' },
  'exchange-exchange-transfer': { zh: '交易所划转', en: 'Exchange transfer' },
  'exchange-visa-mastercard-apple-pay-arrives-about': {
    zh: 'Visa/Master · Apple Pay · 约 5 分钟到账',
    en: 'Visa/Mastercard · Apple Pay · arrives in about 5 minutes',
  },
  'exchange-bank-card-sepa-arrives-about-10': {
    zh: '银行卡 · SEPA · 约 10 分钟到账',
    en: 'Bank card · SEPA · arrives in about 10 minutes',
  },
  'exchange-bank-card-p2p-arrives-about-15': {
    zh: '银行卡 · P2P · 约 15 分钟到账',
    en: 'Bank card · P2P · arrives in about 15 minutes',
  },
  'exchange-1-8-fee': { zh: '费率 1.8%', en: '1.8% fee' },
  'exchange-2-1-fee': { zh: '费率 2.1%', en: '2.1% fee' },
  'exchange-2-3-fee': { zh: '费率 2.3%', en: '2.3% fee' },
  'exchange-hoko-never-touches-money-payment-happens': {
    zh: 'Hoko 不经手你的资金：付款在第三方通道完成，币直接进入你的交易所账户。到账时间与费率以通道实时报价为准。',
    en: "Hoko never touches your money: payment happens on the third-party rail and the coins land directly in your exchange account. Delivery times and fees follow the rail's live quote.",
  },
  'exchange-pay': { zh: '支付', en: 'Pay' },
  'exchange-amount-pay': { zh: '支付金额', en: 'Amount to pay' },
  'exchange-receive-estimated': {
    zh: '收到（预估）',
    en: 'You receive (estimated)',
  },
  'exchange-deposit': { zh: '入金到', en: 'Deposit to' },
  'exchange-continue-payment': {
    zh: '前往支付 →',
    en: 'Continue to payment →',
  },
  'exchange-quotes-sorted-amount-received': {
    zh: '通道报价（按到账金额排序）',
    en: 'Quotes (sorted by amount received)',
  },
  'exchange-best': { zh: '最优', en: 'Best' },
  'exchange-getting-started-task-first-live-trade': {
    zh: '新手任务「首笔实盘交易」→',
    en: 'Getting-started task “First live trade” →',
  },
  // —— Whole sentences with embedded links / values ——
  'exchange-names-api-key-no-longer-valid': {
    zh: '{names} API Key 已失效',
    en: '{names}: API key no longer valid',
  },
  'exchange-names-rejected-these-credentials-key-may': {
    zh: '{names} 拒绝了这组凭证：Key 可能已被删除或过期，也可能与所选环境（实盘 / 模拟盘）不符。请到交易所「API 管理」核对后重新绑定，期间该账户资产不计入总额。',
    en: '{names} rejected these credentials: the key may have been deleted or expired, or it may not match the selected environment (live or demo). Check it under API Management on the exchange and connect again; meanwhile that account is excluded from your total.',
  },
  'exchange-names-balance-reads-not-supported-yet': {
    zh: '{names} 暂不支持资产读取',
    en: '{names}: balance reads not supported yet',
  },
  'exchange-create-under-api-management-v0-tick': {
    zh: '在{v0}「API 管理」创建，只勾选 {v1}，切勿勾选提现；建议在{v2}下创建，与主账户资产隔离、风险更小',
    en: 'Create it under API Management on {v0} and tick only {v1} — never withdrawal. Creating it under {v2} is recommended: assets stay isolated from the main account, which is safer.',
  },
  'exchange-colon-v0': { zh: '：{v0}', en: ': {v0}' },
  'exchange-v0-api-key-connected': {
    zh: '{v0} 已绑定 API Key',
    en: '{v0} API key connected',
  },
  'exchange-paren-v0': { zh: '（{v0}）', en: ' ({v0})' },
  'exchange-v0-v1-disconnect-current-live-account': {
    zh: '{v0}{v1}，请先到{v2}解绑当前实盘账户。',
    en: '{v0}{v1}. Disconnect the current live account under {v2} first.',
  },
  'exchange-ip-allowlist-recommended-add-v1-key': {
    zh: 'IP 白名单（建议）：在 {v0} 侧为此 Key 添加{v1}',
    en: 'IP allowlist (recommended): add {v1} to this key on {v0}',
  },
  'exchange-v0-connecting-blocked': {
    zh: '⛔ {v0}，已阻断绑定',
    en: '⛔ {v0} — connecting was blocked',
  },
  'exchange-configured-ip-allowlist-key-but-hokos': {
    zh: '你为这把 Key 配置了 IP 白名单，但其中缺少 Hoko 的出口 IP：{v0}。 缺了它，读取资产与手动下单可能一切正常，但止盈止损、触发单由另一台服务器发出，会在{v1}被{v2} 拒绝——为免你以为单子挂着、实际执行不了，这里先阻断绑定。请把上面的 IP 补进该 Key 的白名单后重新检测。',
    en: "You configured an IP allowlist for this key, but Hoko's egress IPs are missing from it: {v0}. Without them, reading balances and placing orders by hand may look fine, while TP/SL and trigger orders — sent from a different server — get rejected by {v2} at {v1}. Rather than let you believe protection is in place when it cannot execute, connecting is blocked. Add the IPs above to the key's allowlist and check again.",
  },
  'exchange-keep-assets-safe-hoko-does-not': {
    zh: '为保护你的资产安全，Hoko 不接受带提现权限的 API Key。请回到{v0}关闭该 Key 的提现权限，或重新创建仅含「读取 + 交易」权限的 Key 后再绑定。',
    en: 'To keep your assets safe, Hoko does not accept API keys with withdrawal permission. Turn that permission off for this key on {v0}, or create a new key with read and trade only, then connect it.',
  },
  'exchange-key-carries-permissions-hoko-does-not': {
    zh: '这把 Key 含 Hoko 尚未支持的权限：{v0}。我们无法确认它能做什么，出于安全不予绑定。请重建 Key 只勾「交易」相关权限；若你确认这些权限是安全的，请反馈给我们以便支持。',
    en: 'This key carries permissions Hoko does not support yet: {v0}. Since we cannot tell what they allow, connecting is refused on safety grounds. Recreate the key with trade-related permissions only — and if you are confident these are safe, tell us so we can add support.',
  },
  'exchange-key-has-ip-allowlist-requests-egress': {
    zh: '该 Key 配置了 IP 白名单，但本次请求的出口 IP 不在其中。{v0}',
    en: "This key has an IP allowlist, and this request's egress IP is not on it. {v0}",
  },
  'exchange-ticked-demo-but-v0-says-key': {
    zh: '你勾选了模拟盘，但{v0}判定这组 Key 属于实盘环境。可取消勾选后重新检测；若确需绑定模拟盘，请改用模拟交易（Demo Trading）中创建的 Key。',
    en: 'You ticked demo, but {v0} says this key belongs to the live environment. Clear the checkbox and check again — or, if you really want demo, use a key created in Demo Trading.',
  },
  'exchange-key-created-v0-demo-trading-only': {
    zh: '这组 Key 是在{v0}模拟交易（Demo Trading）环境创建的模拟盘 Key。本平台仅支持绑定实盘 API Key，请改用实盘「API 管理」创建的 Key。',
    en: 'This key was created in {v0} Demo Trading. Only live API keys can be connected here — use one created under live API Management.',
  },
  'exchange-key-created-v0-demo-trading-live': {
    zh: '这组 Key 是在{v0}模拟交易（Demo Trading）环境创建的模拟盘 Key。该交易所已绑定实盘账户，只能换绑同为实盘的 Key，请改用实盘「API 管理」创建的 Key。',
    en: 'This key was created in {v0} Demo Trading. A live account is already connected for this exchange, so only another live key can replace it — use one created under live API Management.',
  },
  'exchange-key-created-v0-demo-trading-tick': {
    zh: '这组 Key 是在{v0}模拟交易（Demo Trading）环境创建的模拟盘 Key。可勾选「这是模拟盘 API Key」后重新检测；若你想绑定实盘，请改用实盘「API 管理」创建的 Key。',
    en: 'This key was created in {v0} Demo Trading. Tick “This is a demo API key” and check again — or, to connect live, use a key created under live API Management.',
  },
  'exchange-behind-proxy-ips-above-may-still': {
    zh: '经代理分流时上述 IP 仍可能与发往 {v0} 的出口不同，以 {v1} 侧记录为准。',
    en: "Behind a proxy the IPs above may still differ from the egress that reaches {v0} — {v1}'s own records are authoritative.",
  },
  'exchange-connected-v0': { zh: '绑定成功{v0}', en: 'Connected{v0}' },
  'exchange-v0-account-connected-hoko-api-key': {
    zh: '{v0} 账户已接入 Hoko · API Key 强加密存储，随时可一键解绑',
    en: 'Your {v0} account is connected to Hoko · the API key is stored strongly encrypted and can be disconnected at any time',
  },
  'exchange-v0-demo-api-key-connected-right': {
    zh: '当前绑定的是 {v0} 模拟盘 API Key。绑定实盘 Key 后，模拟盘期间产生的委托与仓位数据将被清空且无法恢复， 交易页此后展示实盘账户的真实数据。',
    en: 'A {v0} demo API key is connected right now. Connecting a live key clears the orders and positions accumulated on demo — permanently — and the trading pages then show real data from the live account.',
  },
  'exchange-key-belongs-different-v0-account-after': {
    zh: '这组 Key 属于另一个 {v0} 账户。换绑后，现有账户的挂单与持仓将无法在 Hoko 中继续管理。请先撤销全部当前委托并平掉当前仓位，再重新绑定； 或改用现有账户的 API Key。',
    en: "This key belongs to a different {v0} account. After switching, the current account's resting orders and positions can no longer be managed in Hoko. Cancel every open order and close every position first, then connect again — or use an API key from the current account.",
  },
  'exchange-checking-whether-name-still-has-open': {
    zh: '正在检查 {name} 是否还有未了结的委托与持仓…',
    en: 'Checking whether {name} still has open orders or positions…',
  },
  'exchange-checked-name-account-has-no-open': {
    zh: '已检查：{name} 账户当前没有未成交委托与持仓。',
    en: 'Checked: the {name} account has no open orders or positions.',
  },
  'exchange-v0-remain-name-may-still-fill': {
    zh: '{v0}仍留在 {name} 并可能继续成交，Hoko 无法再追踪，也不能撤单或平仓， 需要你自行到 {v2} 处理。',
    en: '{v0} remain on {name} and may still fill. Hoko can no longer track them, cancel them or close them — you will have to handle that on {v2} yourself.',
  },
  'exchange-could-not-determine-whether-account-still': {
    zh: '没能查到该账户在{name}是否还有未了结的委托与持仓。若有，解绑后它们',
    en: 'Could not determine whether this account still has open orders or positions on {name}. If it does, after disconnecting they',
  },
  'exchange-v0-connection-failed-v1': {
    zh: '{v0} 连接失败 · {v1}',
    en: '{v0} connection failed · {v1}',
  },
  'exchange-v0-connected-ip-allowlist-incomplete': {
    zh: '{v0} 已连接 · IP 白名单待补',
    en: '{v0} connected · IP allowlist incomplete',
  },
  'exchange-auto-sync-paused-exchange-keeps-rejecting': {
    zh: '自动同步已暂停：交易所持续拒绝这把 Key。处理好之后刷新工作台即可立刻恢复。',
    en: 'Auto-sync paused: the exchange keeps rejecting this key. Once you fix it, refresh the Dashboard to resume right away.',
  },
  'exchange-v0-connected': { zh: '{v0} 已连接', en: '{v0} connected' },
  'exchange-keys-ip-allowlist-missing-v0-reading': {
    zh: '该 Key 的 IP 白名单缺少 {v0}：读取资产与手动下单不受影响，但止盈止损、触发单由另一台 服务器发出，会在真正触发那一刻被 {v1} 拒绝。 请到 {v2} 把上面的 IP 补进该 Key 的白名单（无需重新绑定）。',
    en: "This key's IP allowlist is missing {v0}. Reading balances and placing orders by hand are unaffected, but TP/SL and trigger orders — sent from a different server — get rejected by {v1} at the moment they fire. Add the IPs above to the key's allowlist under {v2} (no need to reconnect).",
  },
  'exchange-disconnect-v0': { zh: '确认解绑 {v0}？', en: 'Disconnect {v0}?' },
  'exchange-once-lands-balances-refresh-automatically-we': {
    zh: '到账后：资产总览自动刷新 → 建议先完成 {v0}',
    en: 'Once it lands: your balances refresh automatically → we suggest doing {v0} next',
  },
  // The sentence without an offer: used when the exchange is configured with
  // a plain signup link without an offer (lib/exchange-signup.ts)
  'exchange-taking-v0-sign-up-page': {
    zh: '正在跳转到{v0}注册页…{v1}',
    en: 'Taking you to the {v0} sign-up page…{v1}',
  },
  'exchange-not-redirected-v0': {
    zh: '未自动跳转？{v0}',
    en: 'Not redirected? {v0}',
  },
  'exchange-unknown-exchange-sign-up-link-v0': {
    zh: '未知的交易所注册链接{v0}',
    en: 'Unknown exchange sign-up link{v0}',
  },
  'exchange-exchange-rejected-these-credentials-apikey-secretkey': {
    zh: '{exchange} 拒绝了这组凭证：{apiKey}、{secretKey}{passphrase} 可能有误，或 Key 已被删除/过期。请到 {exchange}「API 管理」核对后重新填写。',
    en: '{exchange} rejected these credentials: the {apiKey}, {secretKey}{passphrase} may be wrong, or the key may have been deleted or expired. Check them under API Management on {exchange} and enter them again.',
  },
  'exchange-no-exchange-account-yet': {
    zh: '还没有交易所账户？',
    en: 'No exchange account yet?',
  },
  'exchange-exchange-didnt-return-account-uid-key': {
    zh: '交易所没有返回这组 Key 所属账户的 UID，无法判断是不是已绑定的账户，已阻断绑定。请稍后重试。',
    en: "The exchange didn't return the account UID for this key, so we can't tell whether it's an account you've already connected. Connection blocked — please try again later.",
  },
  'exchange-another-connection-request-just-finished-refresh': {
    zh: '另一个绑定请求刚刚完成，请刷新页面后重试',
    en: 'Another connection request just finished. Refresh the page and try again.',
  },
  'exchange-can-connect-up-max-accounts-per': {
    zh: '该交易所最多绑定 {max} 个账户，请先在「交易所 API 管理」解绑不用的账户',
    en: 'You can connect up to {max} accounts per exchange. Disconnect one you no longer use under Exchange API management first.',
  },
  'exchange-each-hoko-account-can-connect-up': {
    zh: '每个 Hoko 账号最多绑定 {max} 个交易所账户，请先解绑不用的账户',
    en: 'Each Hoko account can connect up to {max} exchange accounts. Disconnect one you no longer use first.',
  },
  'exchange-limit-reached-connecting-new-account-refused': {
    zh: '已达绑定上限：再绑新账户会被拒绝；给上方已绑账户换 Key 不受影响',
    en: 'Limit reached: connecting a new account will be refused. Replacing the key of an account listed above still works.',
  },
  'exchange-e-g-strategy-company': {
    zh: '例如：策略号、公司号',
    en: 'e.g. Strategy, Company',
  },
  'exchange-rename-account': { zh: '修改账户名称', en: 'Rename account' },
  'exchange-connect-another': { zh: '再绑一个', en: 'Connect another' },
  'exchange-when-connect-several-accounts-same-exchange': {
    zh: '同一交易所绑了多个账户时，交易页的账户下拉用它区分；留空则显示掩码 Key。',
    en: 'When you connect several accounts on the same exchange, the account picker on trading pages uses this name to tell them apart. Leave it empty to show the masked key.',
  },
  'exchange-name': { zh: '命名', en: 'Name' },
  'exchange-limit-reached': { zh: '已达绑定上限', en: 'Limit reached' },
  'exchange-rename-failed': { zh: '改名失败', en: 'Rename failed' },
  'exchange-rename-failed-please-try-again-later': {
    zh: '改名失败，请稍后重试',
    en: 'Rename failed. Please try again later.',
  },
  'exchange-account-name': { zh: '账户名称', en: 'Account name' },
  'exchange-save': { zh: '保存', en: 'Save' },
  'exchange-key-doesnt-have-account-read-permission': {
    zh: '这组 Key 没有账户读取权限，Hoko 识别不出它属于哪个账户。请在交易所给这把 Key 加上读取权限（Deribit 需勾选 account:read）后重新绑定。',
    en: "This key doesn't have account read permission, so Hoko can't tell which account it belongs to. Give the key read permission on the exchange (on Deribit, enable account:read), then connect again.",
  },
} as const satisfies Messages;
