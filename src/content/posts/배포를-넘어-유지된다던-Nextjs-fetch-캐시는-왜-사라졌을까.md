---
title: "배포를 넘어 유지된다던 Next.js fetch 캐시는 왜 사라졌을까"
description: "Next.js 16 소스와 공식 문서를 따라가며 fetch 캐시가 어디에 저장되고 언제 비워지는지, 그리고 배포·파드 수·TTL이 적중률에 각각 무엇을 하는지 정리했어요."
published: 2026-12-15T09:00:00+09:00
draft: true
tags: ["Next.js","캐시","쿠버네티스","웹 성능"]
---

식품 상세 페이지는 백엔드 응답을 `fetch(url, { next: { revalidate: 60 * 60 * 24 } })`로 24시간 캐시하고 있어요. 그런데 Sentry 트레이스를 보면 배포 직후 캐시를 타지 못한 요청 비율이 43%에서 66%로 뛰었다가, 18시간쯤 지나서야 돌아왔어요. 하루 중 시간대에 따른 변동(낮 72~87%)이 이보다 커서 숫자만으로 배포 효과를 단정하긴 어려웠지만, 배포가 캐시를 비운다는 건 분명해 보였어요.

이상한 점은 Next.js 소스에 정반대로 적혀 있다는 거예요.

```ts
// we store in .next/cache/fetch-cache so it can be persisted
// across deploys
rootDir = path.join(this.serverDistDir, '..', 'cache', 'fetch-cache')
```

([file-system-cache.ts#L746](https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/lib/incremental-cache/file-system-cache.ts#L746), Next.js 16.4.6)

배포를 넘어 유지되라고 만든 캐시가 왜 배포 때마다 사라졌을까요? 이 질문을 따라가 보면 캐시를 볼 때 "얼마나 오래 두나(TTL)"보다 "누가 언제 비우나"가 더 중요하다는 걸 알 수 있어요.

## fetch 캐시는 두 층으로 되어 있어요

커스텀 `cacheHandler`를 설정하지 않으면 Next.js는 `FileSystemCache`를 써요. 이 핸들러는 두 층으로 되어 있어요.

| 층 | 위치 | 크기 | 수명 |
| --- | --- | --- | --- |
| 메모리 | 프로세스 안 LRU | 기본 50MB (`cacheMaxMemorySize`) | 프로세스가 끝나면 사라짐 |
| 디스크 | `.next/cache/fetch-cache/<키>` | 제한 없음 | 디렉터리가 남아 있는 동안 |

메모리 한도 50MB는 [config-shared.ts#L2304](https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/config-shared.ts#L2304)의 기본값이에요. 메모리에서 밀려난 항목은 디스크에서 다시 읽으니, 실제로 오래 남는 쪽은 디스크예요.

## 그 주석은 무슨 뜻일까?

처음에 본 세 줄을 다시 볼게요. `serverDistDir`은 `.next/server`예요. 그러니 경로는 이렇게 계산돼요.

```text
path.join('.next/server', '..', 'cache', 'fetch-cache')
→ .next/server/..   (한 단계 위로)
→ .next/cache/fetch-cache
```

굳이 한 단계 위로 올라가는 이유는 같은 함수 안의 다른 캐시와 비교하면 보여요.

| 캐시 종류 | 저장 위치 |
| --- | --- |
| 렌더된 페이지(APP_PAGE, PAGES), 라우트 응답 | `.next/server/app`, `.next/server/pages` |
| fetch 응답 | `.next/cache/fetch-cache` |

두 폴더는 빌드할 때 운명이 갈려요. `next build`는 시작하면서 `.next`를 비우는데, 몇몇 이름은 지우지 않고 남겨요.

```ts
recursiveDeleteSyncWithAsyncRetries(
  distDir,
  new Set(['cache', 'dev', 'diagnostics', 'lock', 'trace'])
)
```

([build/index.ts#L1383](https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/build/index.ts#L1383))

`.next/server`는 빌드마다 새로 만들어지고, `.next/cache`는 다음 빌드까지 살아남아요. 그러니 주석의 뜻은 "fetch 캐시는 빌드마다 지워지는 곳이 아니라 살아남는 곳에 넣는다, 그래야 다음 배포에서도 이어 쓸 수 있다"예요.

왜 이렇게 나눴는지는 소스에 적혀 있지 않지만, 짐작은 가요. 렌더된 페이지는 그 빌드의 코드로 만든 결과라서 코드가 바뀌면 버리는 게 맞아요. 반면 fetch 응답은 백엔드 데이터라서 코드가 바뀌어도 그대로 쓸 수 있죠.

다만 이 설계가 통하려면 조건이 있어요. 같은 디스크의 `.next`에서 다시 빌드하거나, 배포 플랫폼이 `.next/cache`를 다음 빌드로 옮겨 줘야 해요. 빌드 캐시 디렉터리를 보존하는 플랫폼이라면 주석 그대로 동작해요.

## 컨테이너에서는 그 디렉터리를 들고 가지 않아요

저희 구조는 그 조건을 하나도 만족하지 않아요. Docker 빌드는 매번 깨끗한 환경에서 해서, 남겨 둘 이전 `.next`가 없어요. 그리고 `output: 'standalone'`으로 빌드해서 이미지에 넣어요. standalone 출력은 서버 실행에 필요한 파일만 추적해서 `.next/standalone`에 복사하는데, `.next/cache`는 그 대상이 아니에요. 실제로 빌드해 보면 `.next/cache`는 있는데 `.next/standalone/.../.next` 안에는 `cache`가 없어요. Dockerfile도 `standalone`, `static`, `public`만 복사하고요.

그래서 새 파드가 뜨면 `.next/cache/fetch-cache`는 빈 디렉터리에서 시작해요. 실행 중에 쌓인 캐시는 컨테이너의 쓰기 레이어에만 있다가, 파드가 교체될 때 같이 버려져요.

공식 문서도 이 상황을 그대로 설명해요. [Self-Hosting 가이드](https://nextjs.org/docs/app/guides/self-hosting)에 따르면 캐시는 기본적으로 메모리와 디스크에 저장돼요. 그리고 쿠버네티스 같은 컨테이너 오케스트레이션에서는 "각 파드가 캐시 사본을 하나씩 갖는다"고 적혀 있어요.

정리하면 캐시의 수명은 TTL이 아니라 파드의 수명으로 끝나요. 배포는 모든 파드를 한꺼번에 교체하는 일이라, 결국 전체 캐시를 한 번에 비우는 일이 돼요.

## 그런데 TTL이 지나도 캐시는 남아 있어요

여기서 흥미로운 동작이 하나 더 있어요. 24시간이 지난 항목은 어떻게 될까요?

`FileSystemCache`에는 파일을 지우는 코드가 없어요. 만료된 파일도 디스크에 그대로 남아요. 그리고 `fetch`가 만료된 항목을 찾으면 이렇게 처리해요.

```ts
if (entry.isStale) {
  // 백그라운드에서 원본 fetch를 다시 보내 캐시를 갱신하고
  workStore.pendingRevalidates[cacheKey] = doOriginalFetch(true)...
}
cachedFetchData = entry.value.data // 응답에는 오래된 값을 바로 쓴다
```

([patch-fetch.ts#L1119](https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/lib/patch-fetch.ts#L1119) 부근, 간추림)

stale-while-revalidate 방식이에요. 만료된 항목은 오래된 값으로 바로 응답하고, 새 값은 따로 받아 와요. 결과를 서버 캐시에 다시 저장하는 소비자(`'use cache'` 안 등)일 때만 새 값을 기다려요.

그럼 요청을 기다리게 만드는 진짜 미스는 언제 생길까요? 그 파드에 그 URL의 파일이 아예 없을 때, 즉 그 파드가 그 URL을 처음 볼 때뿐이에요.

이렇게 놓고 보면 두 가지 비용이 서로 다른 것에 묶여 있어요.

| 비용 | 무엇이 정하나 |
| --- | --- |
| 백엔드 호출 수 (갱신 포함) | TTL, 파드 수 |
| 사용자가 기다리는 미스 | 파드가 그 URL을 처음 보는 횟수 = 파드 수 × 파드 교체(배포) 횟수 |

TTL을 늘리면 백엔드 호출은 줄지만, 배포 직후 느려지는 건 막지 못해요. 배포 직후의 느림은 TTL이 아니라 파드 수명의 문제니까요.

## 적중률을 식으로 놓고 보면

백엔드 호출 쪽을 조금 더 들여다볼게요. 어떤 URL이 하루에 평균 λ번 요청되고(포아송 도착), TTL이 T, 파드 N개에 요청이 고르게 나뉜다고 해 볼게요.

한 파드 입장에서 그 URL은 하루 λ/N번 들어와요. 캐시를 갱신한 순간부터 T 동안 들어오는 요청은 전부 적중하고, T가 지난 뒤 처음 들어온 요청이 다시 갱신을 일으켜요. 갱신 한 번당 평균 적중 수가 λT/N이니, 적중률은 이렇게 돼요.

```text
x = λ·T / N
적중률 = x / (1 + x)
```

식품처럼 롱테일이 긴 페이지를 넣어 보면 이래요. 일주일에 한 번 정도 요청되는 상세 페이지(λ ≈ 0.14/일)라고 해 볼게요.

| 조건 | x | 적중률 |
| --- | --- | --- |
| 공유 캐시(N=1), TTL 24시간 | 0.14 | 약 12% |
| 파드 2개, TTL 24시간 | 0.07 | 약 6.5% |
| 공유 캐시, TTL 7일 | 0.98 | 약 49% |

이 식이 말해 주는 게 세 가지 있어요.

- 파드를 늘리면 적중률이 떨어져요. 같은 URL을 파드마다 따로 채워야 하니까요.
- 롱테일 페이지는 저장소를 공유해도 TTL 24시간으로는 적중률이 낮아요. 저장소보다 TTL과 무효화 전략이 더 크게 작용해요.
- 반대로 인기 페이지는 λ가 커서 어떤 조건에서도 금방 적중률이 올라와요. 배포 뒤 "18시간쯤 지나 회복"된 건 트래픽 대부분을 차지하는 인기 페이지가 먼저 채워졌기 때문이라고 볼 수 있어요. 일주일에 한 번 오는 페이지라면 파드 하나를 채우는 데만 평균 2주가 걸리고, 파드 2개를 다 채우려면 그보다 더 걸려요.

## 디스크는 계속 차요

파일을 지우지 않는다는 건 다른 문제도 만들어요. URL 종류가 늘수록 파드 디스크가 계속 차요.

저희 서비스의 식품은 사이트맵 기준 약 4만 6천 개이고, 식품 하나당 캐시 항목 네 종류를 합치면 대략 7KB예요(응답 표본으로 낸 추정). 지금은 파드당 수백 MB 수준이지만, 식품이 33만 개로 늘면 파드당 2.3GB쯤 돼요. 쿠버네티스는 컨테이너가 ephemeral-storage 한도를 넘으면 파드를 축출해요. 메모리 LRU 50MB에는 그중 2% 남짓만 들어가고요.

기본 파일 캐시를 계속 쓴다면, 오래된 파일을 주기적으로 지우는 작업이나 디스크 사용률 모니터링을 따로 챙겨야 해요.

## 공유 캐시로 바꾸면 해결될까?

공식 해법은 `cacheHandler`로 Redis 같은 공유 저장소를 붙이는 거예요. 그러면 파드 수와 배포가 적중률에서 빠져요. 다만 소스와 문서를 같이 보면 놓치기 쉬운 지점이 있어요.

먼저 설정 이름이 비슷해서 헷갈려요. fetch 캐시와 페이지 캐시는 `cacheHandler`(단수)로 가요. `cacheHandlers`(복수)는 `'use cache'` 지시어 전용이라 fetch 캐시에는 영향이 없어요([cacheHandlers 문서](https://nextjs.org/docs/app/api-reference/config/next-config-js/cacheHandlers)).

다음으로 2MB 제한이 꺼져요. 기본 핸들러는 2MB가 넘는 fetch 응답을 저장하지 않는데, 커스텀 핸들러를 쓰면 이 검사를 건너뛰어요.

```ts
// FetchCache has upper limit of 2MB per-entry currently
if (
  ctx.fetchCache &&
  itemSize > 2 * 1024 * 1024 &&
  // We ignore the size limit when custom cache handler is being used
  !this.hasCustomCacheHandler && ...
```

([incremental-cache/index.ts#L818](https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/lib/incremental-cache/index.ts#L818))

수 MB짜리 목록 응답이 있다면 그대로 Redis에 들어가요. 크기 제한은 핸들러가 직접 걸어야 해요.

마지막은 태그 장부예요. 문서는 공유 핸들러가 지켜야 할 조건으로 저장소 크기를 TTL이나 크기 기반 축출로 제한하라고 해요. 그리고 `revalidateTag`가 모든 파드에 통하도록 태그 인덱스를 공유 저장소에 두라고 해요. 그런데 "키 → 태그" 목록을 해시 하나에 쌓는 식으로 구현하면, 항목 자체는 TTL로 사라져도 장부는 남아서 계속 커져요. 실제로 몇몇 기성 라이브러리는 이 장부를 `revalidateTag` 때마다 통째로 스캔해요.

장부 대신 "태그별 마지막 무효화 시각"만 짧은 만료와 함께 저장하는 방법도 있어요. 읽을 때 항목의 저장 시각과 비교하면 되고, 시각 키는 스스로 만료되니 장부가 커지지 않아요.

그리고 `cacheMaxMemorySize: 0`도 함께 고민해야 해요. 문서는 공유 핸들러를 쓸 때 0으로 두라고 하는데, 그러면 모든 읽기가 네트워크를 타요. 앞에 로컬 메모리를 두면 빠르지만, 다른 파드에서 무효화한 값을 잠깐 볼 수 있어요. 무엇을 포기할지 정해야 해요.

## 직접 확인해 보려면

기본 핸들러가 어떻게 동작하는지는 환경 변수 하나로 볼 수 있어요.

```bash
NEXT_PRIVATE_DEBUG_CACHE=1 node .next/standalone/server.js
```

`FileSystemCache: using memory store for fetch cache` 같은 로그가 찍혀요. 파드 안에서 `du -sh .next/cache/fetch-cache`를 재 보면 디스크가 얼마나 찼는지도 바로 보여요.

## 마치며

처음엔 배포 직후 느려지는 걸 보고 "TTL을 늘리면 되겠지"라고 생각했어요. 그런데 소스를 따라가 보니 TTL은 백엔드 호출 수를 정하고, 사용자가 기다리는 미스는 파드가 언제 새로 뜨는지가 정하고 있었어요. 캐시를 설계할 때 "얼마나 오래 두나"보다 "이 캐시는 누구의 수명을 따라가나"를 먼저 물어봐야 한다는 걸 배웠어요.

### 참고 자료

- [Next.js — Self-Hosting: Configuring Caching](https://nextjs.org/docs/app/guides/self-hosting)
- [Next.js — cacheHandler](https://nextjs.org/docs/app/api-reference/config/next-config-js/incrementalCacheHandlerPath)
- [Next.js — cacheHandlers](https://nextjs.org/docs/app/api-reference/config/next-config-js/cacheHandlers)
- [Next.js — cacheMaxMemorySize](https://nextjs.org/docs/app/api-reference/config/next-config-js/cacheMaxMemorySize)
- [Next.js — output: standalone](https://nextjs.org/docs/app/api-reference/config/next-config-js/output)
- Next.js 16.4.6 소스: [build/index.ts](https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/build/index.ts), [file-system-cache.ts](https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/lib/incremental-cache/file-system-cache.ts), [incremental-cache/index.ts](https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/lib/incremental-cache/index.ts), [patch-fetch.ts](https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/lib/patch-fetch.ts)
