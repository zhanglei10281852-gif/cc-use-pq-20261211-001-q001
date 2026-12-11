# 水站光谱采样取证
交班工程师可以用同一份本地捕获重建仪表开机、同步、通道采样和采样关闭的过程。报告区分完整、取消、中断、读数不合格和未结束的窗口。报告中的两项读数是台架用代理量。
## 运行
使用 Node.js 22.23.4 和 npm 10.9.9。项目仅用 Node 内置模块。
```sh
npm test
npm run build
npm run acceptance
npm run acceptance:volumes
node samples/bench.mjs /tmp/spectrometer-bench
node samples/volumes-bench.mjs /tmp/volume-bench
node bin/station-trace.mjs --help
```
`scan` 接收捕获、校准清单和案件目录；也可以用 `--manifest` 接收有序分卷清单办理同一次采集（详见文末“有序分卷办理”）。每次提交一代检查点。指定事件数可以分段办理，之后用相同输入继续。完整案件再次扫描返回同一提交。默认考察最新代，`report`、`audit`、`explain`、`witness` 可以用 `--generation` 查历史。 `compare` 显示两代之间新增的字节区间、丢失、开机变化及采样结论；分卷案件还列出新增的重叠与冲突。
`report` 给出整案摘要；分卷案件额外给出每卷的逻辑范围、物理范围以及已观察的一致重叠和冲突。 `explain` 以十进制开机号和采样号组成的 `boot:cycle` 展开某次采样的通道证据及关闭原因。 `audit` 从任意字节偏移列出相交的第一个记录及其后记录，使用返回的 `continuation` 翻页；偏移是统一的逻辑坐标，单文件案件仍是原文件偏移。 `witness` 需要原捕获（单文件）或原分卷清单，核对采样点及其时钟锚在原始字节中的位置、摘要与 ADC 数据，并把跨卷帧逐段绑定到具体卷的物理区间。 `verify` 需要原捕获和清单（或分卷清单），对全部已提交代从头重放并核对。
捕获逻辑轴上限 8 MiB，分卷清单最多 64 卷、清单文件不超过 256 KiB；案件单次捕获最多 20,000 个取证事件，每案最多 256 代，每代最多 32 MiB。案件目录位于支持硬链接的本地文件系统。Linux 上提交会同步文件与目录。案件快照做内容校验与重放，持有原捕获（或全部原卷）和校准文件才能对数值归属完成独立验证。
## 二进制协议
字段均为小端。每帧以 ASCII `SPTR` 起始，接版本 u8、类型 u8、负载长度 u16、开机号 u32、序号 u32、原始毫秒计数 u32、负载，最后是 CRC-32/ISO-HDLC u32。校验范围从版本字节到负载末尾。版本为 1，负载最多 256 字节。证据偏移是从文件开头计算的半开区间。帧边界恢复会记录坏候选及跳过的字节。校验通过但无法理解的帧保留实际边界。
| 类型 | 有序负载字段 |
| --- | --- |
| 1 BOOT | 设备 u32、板卡 u16、固件 u16 |
| 2 SYNC | UTC 微秒 u64、不确定度微秒 u32 |
| 3 BEGIN | 窗口 u32、校准版 u16、曝光微秒 u32、通道数 u8、亮采重复数 u8 |
| 4 ADC | 窗口 u32、采样序位 u8、通道数 u8、各 ADC u16 |
| 5 SEAL | 窗口 u32 |
| 6 CANCEL | 窗口 u32、原因 u8（1 人工、2 光源联锁、3 电源切换） |
| 7 SHUTDOWN | 空 |
同一捕获来自一台设备。开机标签在本文件内不可复用，窗口号在所在开机内不可复用。滑过 32 位边界时仍按前向距离判断，只接受小于半圈的推进。精确重送按最后一帧判定。丢帧和弃用字节打断正在采样的窗口并使当前时间锚失效。校验通过的同序号冲突打断窗口。不同启动周期重新建立 UTC 证据。可信时间最长延伸 900 秒并增加 50 ppm 的计时不确定度。跨锚的窗口报告会单独标明。
## 采样和校准
校准清单由 `schema: 1` 和 `revisions` 组成。每个版本声明设备号、板卡号、适用固件闭区间、校准版本、通道定义和质量阈值。通道按物理顺序排列，包含波长、两项代理量响应、权重和饱和界。示例可以由台架脚本生成。测量先有同窗口遮光读数，随后是 1–5 组顺序亮采，再由封口帧确认。拟合以 1000 微秒曝光为参照。所有设置、帧内容和估计值只适用于自带的合成台架。

## 有序分卷办理
记录盒更换存储卷时会重复写入一段尾部，也可能在卷边界截断帧，或让两份卷标覆盖同一逻辑位置却留下不同字节。除单文件 `--capture` 外，`scan`、`verify`、`witness` 现在接受有序分卷清单 `--manifest <manifest.json>`；`--capture` 与 `--manifest` 必须恰好提供一个。

清单为 `schema: 1`，`volumes` 按采集顺序排列（各卷 `logicalStart` 不得倒序），最多 64 卷。每个卷条目标明逻辑起点与实存范围：

| 字段 | 含义 |
| --- | --- |
| `id` | 卷标签，清单内唯一；所有证据出处都用它回指具体卷 |
| `path` | 卷镜像路径；相对路径相对于清单所在目录解析，也可给绝对路径 |
| `logicalStart` | 该卷第一个实存字节在整次采集逻辑坐标中的起点 |
| `physicalStart` | 可选，卷文件内实存范围的起始字节，默认 `0` |
| `length` | 实存字节数；在场卷缺省时取文件剩余长度；文件缺失的卷必须显式声明 |

卷的逻辑覆盖为半开区间 `[logicalStart, logicalStart + length)`，卷内物理范围为文件的 `[physicalStart, physicalStart + length)`。清单字节哈希以及每卷的 `id`、逻辑起点、物理起点、长度、在场状态和实存字节 SHA-256 都进入检查点身份；校准清单哈希仍一并固化。替换任一已纳入案件的卷（哪怕等长改一个字节）后，继续 `scan`、`verify` 与 `witness` 都会发现身份不一致并拒绝提交；`report`、`explain`、`compare --generation` 等只读历史仍保有各代当时的结论。

逻辑轴按所有卷端点切成原子段，逐段判定并在事件流与 `report.volumes` 中明确区分四种字节状态：

| 情形 | 记录 | 处理语义 |
| --- | --- | --- |
| 多卷覆盖且字节一致 | `volumes.overlaps` 一条去重记录 | 重叠只贡献一次逻辑证据，记录共享摘要和每卷物理出处；重叠区上的帧在证据点 `sources` 中可追溯到两卷 |
| 多卷覆盖但字节冲突 | `overlap-conflict` 事件与 `volumes.conflicts` | 冲突窗口不能凭任一副本确认为有效，正在进行的窗口以 `overlap-conflict` 中断、时间锚失效；冲突之后完整且独立的窗口仍正常开启、收齐亮采、封口并参与拟合 |
| 清单声明的卷文件不存在 | `missing-volume` 事件 | 缺卷：按声明的实存范围登记缺失，中断当前窗口并使时间锚失效 |
| 没有任何卷覆盖的逻辑段 | `storage-gap` 事件 | 实存缺口：与缺卷分别计数和展示，同样打断窗口与时间锚 |
| 字节在场但 CRC 或负载校验失败 | `discarded-bytes` 事件（含 `candidates`） | 帧本身损坏：沿用单文件的坏候选恢复、候选计数和跳过区间 |

跨卷但字节连续的完整帧（包括恰好在 ADC 负载中间换卷、以及一致尾部重叠拼接出的帧）在逻辑扫描中重组为普通帧，序号、时钟回绕、重送、丢帧和封口/光谱判断与无争议连续采集完全相同；分段交接时前一代停在开放窗口，下一代用同一清单从提交游标继续，交班者看到的 `openWindow` 与最终读数和一次连续扫描一致。所有逻辑事件仍按逻辑半开偏移首尾相接，因此 `audit --offset`、`witness` 的偏移引用与旧单文件案件使用同一坐标；已有单文件案件、原偏移引用和 `--capture` 流程保持不变。

`report.volumes` 给出每卷的逻辑范围与物理范围、已观察的一致重叠（双方卷 id、物理区间、摘要）和冲突（各方物理区间与摘要）；`compare` 的 `volume` 段给出两代之间新观察到的重叠与冲突。`witness --manifest` 会把每个采样点的逻辑帧字节与各卷对应物理切片逐段比对，并输出每段切片的十六进制和摘要，独立证明读数字节来自哪一卷。

台架与验收：
```sh
node samples/volumes-bench.mjs /tmp/volume-bench
node bin/station-trace.mjs scan --manifest /tmp/volume-bench/manifest.json \
  --calibration /tmp/volume-bench/bench-calibration.json --case /tmp/volume-bench/case
node bin/station-trace.mjs report --case /tmp/volume-bench/case
node bin/station-trace.mjs witness --case /tmp/volume-bench/case \
  --manifest /tmp/volume-bench/manifest.json --cycle 7:41
npm run acceptance:volumes
```
`volumes-bench` 生成三卷场景：一卷在深色 ADC 负载中间结束、下一卷以 40 字节相同尾部重叠接续（周期 `7:41` 跨卷可用，读数 `{dissolvedProxy: 20, scatteringProxy: 5}`）；第三卷与第二卷在 `[312,352)` 冲突并改了 `7:42` 的亮采字节（该周期判为 `overlap-conflict`）；冲突之后的 `7:43` 独立确认且读数相同。同目录 `reference.capture` 是无争议连续逻辑流，可与分卷报告逐周期对照。

