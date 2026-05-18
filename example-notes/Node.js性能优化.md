# Node.js 性能优化
<!-- status:permanent -->
#Node #性能 #后端

## 内存管理
- 避免内存泄漏
- 使用流处理大文件
- 参考 [[系统设计-微服务]] 的内存限制配置

## 缓存策略
```javascript
const cache = new Map();

async function getData(key) {
  if (cache.has(key)) return cache.get(key);
  const data = await fetchFromDB(key);
  cache.set(key, data);
  return data;
}
```

## 异步优化
- `Promise.all` 并行处理
- 避免回调地狱
- 使用 [[TypeScript高级类型]] 定义异步返回类型

## 监控指标
- CPU 使用率
- 内存占用
- 事件循环延迟

## 相关笔记
- [[React最佳实践]] - 前端性能配合
- [[项目A-重构计划]] - 性能要求
- [[设计模式-观察者]] - 事件驱动架构