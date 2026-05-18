# TypeScript 高级类型
<!-- status:permanent -->
#TypeScript #类型系统

## 条件类型
```typescript
type IsString<T> = T extends string ? true : false;
```

## 映射类型
```typescript
type Readonly<T> = {
  readonly [P in keyof T]: T[P];
};
```

## 模板字面量类型
```typescript
type EventName = `on${Capitalize<string>}`;
```

## 应用场景
- [[React最佳实践]] - Props 类型定义
- [[项目A-重构计划]] - 类型迁移策略

## 工具类型
| 类型 | 用途 |
|------|------|
| `Partial<T>` | 所有属性可选 |
| `Required<T>` | 所有属性必填 |
| `Pick<T, K>` | 选取部分属性 |
| `Omit<T, K>` | 排除部分属性 |

## 相关笔记
- [[算法-动态规划]] - 类型推导的递归思维
- [[Node.js性能优化]] - 编译时优化