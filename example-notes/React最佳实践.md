# React 最佳实践
<!-- status:permanent -->
#React #前端 #最佳实践

## 组件设计原则
1. 单一职责
2. 组合优于继承
3. 使用 [[TypeScript高级类型]] 定义 Props

## 性能优化
- `React.memo` 避免不必要的重渲染
- `useMemo` 和 `useCallback` 缓存计算/函数
- 参考 [[Node.js性能优化]] 中的通用原则

## 状态管理
```typescript
// 使用 Redux Toolkit
import { createSlice } from '@reduxjs/toolkit';

const counterSlice = createSlice({
  name: 'counter',
  initialState: { value: 0 },
  reducers: {
    increment: (state) => { state.value += 1; },
  },
});
```

## 设计模式应用
- 组合模式：组件嵌套
- [[设计模式-观察者]]：事件订阅
- 策略模式：条件渲染

## 相关笔记
- [[项目A-重构计划]] - 实际应用案例
- [[代码审查规范]] - 代码质量标准
- [[系统设计-微服务]] - 后端架构配合