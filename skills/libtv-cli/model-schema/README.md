# 模型 Schema — 索引

[`libtv model <modelKey>`](../commands/model.md) 输出的单模型 `schema` 对象由四块组成。本目录每块一文件，只解释**字段含义**与**校验逻辑**。

## 四块概览

| 块                        | 回答的问题                                     | 详见                             |
| ------------------------- | ---------------------------------------------- | -------------------------------- |
| **`properties`**          | 有哪些可调参数、控件、默认值、合法取值         | [properties.md](./properties.md) |
| **`properties.modeType`** | 支持的生成模式，及各模式下媒体的入边数量上下限 | [mode-type.md](./mode-type.md)   |
| **`config`**              | 设置面板布局、任务映射（命令行无需关心布局）   | [config.md](./config.md)         |
| **`rules`**               | 参数校验规则：当前是否**允许发起一次生成**     | [rules.md](./rules.md)           |

## 参数联动与参考素材

- `settingsRules` 可以按当前模式、素材输入和参数值限制其他参数及 `count`。提交时如有冲突，请修改参数后重试。CLI 不静默更改生成数量。
- `component: "multiButton"` 用 JSON 数组传值。例如模型声明了 `formats` 时可用 `-s 'formats=["mp3","wav"]'`。按枚举类型匹配、去重并按枚举顺序提交。遵守 `minSelected`、`maxSelected`，清空可选字段传 `[]`。
- 视频参考素材按 `properties.modeType.maxByTypeByMode` 分别限制图片、视频和音频，混合参考还受总数限制。提交时检查 `properties.mediaConstraints` 声明的格式、体积、尺寸、时长等。`--attachment` 和 `--link` 按独立的附件协议处理。
