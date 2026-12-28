# `libtv video` — 视频节点后处理（高清 / 样片转正片）

对画布上**已生成成功的 `video` 节点**做后处理：在源节点右侧**新建**一个视频节点、自动从源节点连线，随后立即发起生成并**同步等待终态**。对应画布视频节点工具栏的「高清」与样片节点的「生成正片」入口。目标画布由 `-p` 指定，分组范围由 `-g` 指定（缺省来源均见 [../concepts/context.md](../concepts/context.md)）。

普通的视频生成（文生 / 图生 / 参考等）不走本命令，用 [`libtv node … --run`](./node.md)，参数见 [../node-types/video.md](../node-types/video.md)。

## 子命令

| 子命令                            | 作用                                             |
| --------------------------------- | ------------------------------------------------ |
| **`libtv video hd list`**         | 列出可用的视频高清（超分）模型。                 |
| **`libtv video hd -n <node>`**    | 对源视频节点做高清：右侧新建高清节点并生成。     |
| **`libtv video final -n <node>`** | 按样片模型配置新建正片节点，沿用原任务参数生成。 |

两个执行子命令都**不带 `-n` 时只打印帮助**、不执行。

## 公共参数

以下参数 `video hd`（执行模式）与 `video final` 通用。

| 选项                      | 必填 | 说明                                                                                                   |
| ------------------------- | ---- | ------------------------------------------------------------------------------------------------------ |
| `-n, --node <node>`       | 是   | 源视频节点 id 或展示名（精确匹配、id 优先，同 [`node`](./node.md) 的 `<node>`）；须为 `video` 节点。   |
| `-p, --project <project>` | 否   | 目标画布 **UUID**。                                                                                    |
| `-g, --group <group>`     | 否   | 父级普通分组：`-n` 只在该组子节点内解析，新节点也挂入该组。未传时若已 `group use` 则自动套用绑定分组。 |
| `--x <n>` / `--y <n>`     | 否   | 新节点的画布坐标（像素）；默认取源节点位置向右偏移、纵向对齐。                                         |

### `libtv video hd list`

用法骨架：`libtv video hd list`

**位置参数**：`list`（字面量）。

**输出**：`nodeType`、`generatorType`（固定 `enhance`）、`defaultModelKey`（缺省使用的高清模型）、`models`（每项含 `modelKey` / `modelName`）。

### `libtv video hd -n <node>`

用法骨架：`libtv video hd -n <node> [--model <modelName>] [flags]`

**前置条件**：源节点须已有可用视频。

**选项**（另支持上方公共参数）

| 选项              | 必填 | 说明                                                                                  |
| ----------------- | ---- | ------------------------------------------------------------------------------------- |
| `--model <model>` | 否   | 高清模型名字（`modelName`）；缺省取 `video hd list` 里的 `defaultModelKey` 对应模型。 |

**输出**：同 [`node --run`](./node.md) 的终态 JSON（作用对象是新建的高清节点）；失败终态退出码非 0。

### `libtv video final -n <node>`

用法骨架：`libtv video final -n <node> [flags]`

源节点须有成功的视频任务。CLI 读取原任务模型的 `config.draftToFinal`，检查原参数是否满足 `when`，按 `targetModelKey` 选择正片模型。同模型转正必须配置 `when`。配置生效后，条件不符、已转正或无法匹配当前产物时直接拒绝，不回退到旧协议。

通用协议下，每条产物优先使用自己的 `expires_at`（毫秒）。只有该字段缺失时才按原任务开始时间和 `validityDays` 计算截止时间。过期或无法确定有效期时不提交。

`--resolution` 可选值由 `resolutions` 声明，省略时使用 `defaultResolution`。

仅原任务为 Seedance 2.5 样片（`star-video2.5-draft`）且没有有效配置时，沿用旧协议。支持 `1080p`（默认）和 `4k`。北京时间 2026 年 10 月 28 日 10 点起创建的任务有效期为 14 天，此前为 7 天。缺少创建时间时按开始时间选规则，期限始终从任务开始时间计算。其他模型缺少有效配置时不提交。

一次仅升级当前选中的一条样片。同一输出、同一分辨率已有生成中或已完成的正片时，先查看已有节点，确认愿意再次消耗积分后才使用 `--confirm-repeat`。

正片使用样片任务在服务端保存的原参数提交，**不接受** `-s` 改参；想换参数请重新生成样片。

**输出**：`ok`、`nodeKey`（新正片节点）、`name`、`sourceNodeKey`、`taskId`、`status`；成功时 `ok: true` 并带 `url`（`string[]`）。失败终态（`status` 为 `3` 失败 / `4` 超时）时 `ok: false`、带 `failedReason`（无 `url`），stderr 打印失败原因，退出码非 0——与 [`node --run`](./node.md) 的终态口径一致。

## 示例

```bash
# case 1: 先看有哪些高清模型
libtv video hd list

# case 2: 用默认高清模型对「镜头-01」做高清（阻塞到终态）
libtv video hd -n "镜头-01"

# case 3: 指定高清模型，并限定在某分组内解析源节点
libtv video hd -n "镜头-01" --model "<modelName>" -g "首集分镜"

# case 4: 有效期内转换样片（假设该模型支持 4k）
libtv video final -n "镜头-01-样片" --resolution 4k

# case 5: 取出正片地址；失败 / 超时时退出码非 0，原因在 stderr
set -o pipefail
URL=$(libtv video final -n "镜头-01-样片" | jq -r '.url[0]') || echo "正片生成失败"
```
