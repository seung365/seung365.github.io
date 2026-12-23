---
title: "배포를 넘어 유지된다던 Next.js fetch 캐시는 왜 사라졌을까"
description: "Next.js 16 소스와 공식 문서를 따라가며 fetch 캐시가 어디에 저장되고 언제 비워지는지, 그리고 배포·파드 수·TTL이 적중률에 각각 무엇을 하는지 정리했어요."
published: 2026-12-16T13:00:00+09:00
tags: ["Next.js","캐시","쿠버네티스","웹 성능"]
---

식품 상세 페이지는 백엔드 응답을 `fetch(url, { next: { revalidate: 60 * 60 * 24 } })`로 24시간 캐시하고 있어요. 그런데 배포 직후에는 캐시를 못 타는 요청이 눈에 띄게 늘었다가, 하루쯤 지나서야 돌아왔어요.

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

그럼 요청을 기다리게 만드는 진짜 미스는 언제 생길까요? 크게 두 경우예요. 하나는 그 파드에 그 URL의 파일이 아예 없을 때, 즉 그 파드가 그 URL을 처음 볼 때예요. 다른 하나는 `revalidateTag`로 태그를 무효화했을 때예요. 이때는 오래된 값을 주지 않고 바로 새로 받아요([file-system-cache.ts#L430](https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/lib/incremental-cache/file-system-cache.ts#L430)). 태그 무효화는 일부러 부르는 것이니, 이 글에서는 첫 번째 경우를 따라가 볼게요.

이렇게 놓고 보면 두 가지 비용이 서로 다른 것에 묶여 있어요.

| 비용 | 무엇이 정하나 |
| --- | --- |
| 백엔드 호출 수 (갱신 포함) | TTL, 파드 수 |
| 사용자가 기다리는 미스 | 파드가 그 URL을 처음 보는 횟수 = 파드 수 × 파드 교체(배포) 횟수 |

TTL을 늘리면 백엔드 호출은 줄지만, 배포 직후 백엔드를 기다리는 요청이 늘어나는 건 막지 못해요. 새 파드에는 오래된 항목조차 없으니까요. 그 요청 한 건의 비용은 백엔드 응답 시간 한 번이라 크진 않을 수 있지만, 파드 수와 배포 횟수만큼 반복돼요.

## 적중률을 식으로 놓고 보면

백엔드 호출 쪽을 조금 더 들여다볼게요. 어떤 URL이 하루에 평균 λ번 요청되고, TTL이 T, 파드 N개에 요청이 고르게 나뉜다고 해 볼게요.

요청은 서로 상관없이 무작위로, 평균 속도만 일정하게 들어온다고 가정할게요(포아송 도착). 실제 트래픽은 시간대나 크롤러 때문에 더 몰려서 들어오니, 아래 식은 정확한 예측보다는 방향을 보는 근사로 읽어 주세요.

한 파드 입장에서 그 URL은 하루 λ/N번 들어와요. 캐시를 갱신한 순간부터 T 동안 들어오는 요청은 전부 적중하고, T가 지난 뒤 처음 들어온 요청이 다시 갱신을 일으켜요. 갱신 한 번당 평균 적중 수가 λT/N이니, 적중률은 이렇게 돼요.

```text
x = λ·T / N
적중률 = x / (1 + x)
```

숫자를 넣어 볼게요. 상세 페이지가 5만 개이고 하루 요청이 10만 건인 서비스라고 가정할게요. 페이지 하나당 하루 평균 2번 요청되는 셈이에요. 파드는 2개, TTL은 24시간이에요.

| 조건 | 페이지당 하루 요청(λ) | x | 적중률 |
| --- | --- | --- | --- |
| 기준 (파드 2개, TTL 24시간) | 2 | 1 | 50% |
| 기준, 공유 캐시라면 | 2 | 2 | 약 67% |
| 페이지가 50만 개로 늘고 요청 수는 그대로 (파드 2개, 24시간) | 0.2 | 0.1 | 약 9% |
| 같은 조건, 공유 캐시 | 0.2 | 0.2 | 약 17% |
| 같은 조건, 공유 캐시 + TTL 7일 | 0.2 | 1.4 | 약 58% |

모든 페이지가 똑같이 인기 있다고 놓은 거친 근사예요.

이 표가 말해 주는 게 세 가지 있어요.

- 파드를 늘리면 적중률이 떨어져요. 같은 URL을 파드마다 따로 채워야 하니까요. 공유 캐시로 바꾸기만 해도 50%에서 67%로 올라요.
- 같은 트래픽에 페이지 종류만 늘면 적중률은 확 떨어져요. 페이지 하나가 받는 요청이 줄어서, 24시간 TTL로는 공유 캐시여도 20%가 안 돼요. 이때는 저장소보다 TTL과 무효화 전략이 더 크게 작용해요.
- 배포 직후 회복 속도도 이 식으로 설명돼요. 하루 2번 요청되는 페이지는 파드 2개로 나뉘면 각 파드에 하루 1번꼴로 들어와요. 새 파드가 그 페이지를 처음 보기까지 평균 하루쯤 걸리죠. 배포 뒤 미스율이 돌아오는 데 하루 가까이 걸리는 이유예요. 덜 찾는 페이지는 그보다 오래 걸리고요.

## 디스크는 계속 차요

파일을 지우지 않는다는 건 다른 문제도 만들어요. 한 번이라도 요청된 키는 파드 디스크에 계속 남아요.

캐시 키는 URL만으로 만들지 않아요. URL, method, 헤더, body 등을 한데 묶어 만들어요([index.ts#L479](https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/lib/incremental-cache/index.ts#L479)). 쿼리스트링이 다르거나 헤더가 하나만 달라도 파일이 따로 생겨요.

예를 들어 상품 10만 개짜리 쇼핑몰이 있다고 해 볼게요. 상품 상세 하나가 부르는 fetch 응답을 합치면 10KB쯤 된다고 하면 이렇게 돼요.

- 상품을 한 번씩만 거쳐 가도 파드마다 약 1GB가 쌓여요. 파드가 3개면 같은 데이터가 3벌이에요.
- 검색 결과(`/search?q=...`)까지 캐시하면 검색어마다 키가 생겨서, 키 종류에 사실상 끝이 없어요.
- 메모리 LRU 50MB에는 이 중 5천 개 남짓만 들어가요. 나머지는 전부 디스크에서 읽어요.

쿠버네티스는 컨테이너가 ephemeral-storage 한도를 넘으면 파드를 축출해요. 디스크가 다 차는 순간이 곧 파드가 내려가는 순간인 거죠. 역설적으로 배포가 잦은 서비스는 배포가 디스크를 비워 줘서 이 문제를 못 느끼다가, 배포 간격이 길어지면 갑자기 마주칠 수 있어요.

기본 파일 캐시를 계속 쓴다면 오래된 파일을 주기적으로 지우는 작업이나 디스크 사용률 모니터링을 따로 챙겨야 해요. 그리고 검색어처럼 키가 끝없이 늘 수 있는 요청은 애초에 캐시하지 않는 게 좋아요.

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

## 직접 돌려 보면

지금까지의 이야기를 최소한의 앱으로 직접 확인해 봤어요. Next.js 16.4.6에 페이지 하나만 있는 앱이에요.

```jsx
// next.config.mjs
export default { output: 'standalone' }

// app/posts/[id]/page.jsx
import { cookies } from 'next/headers'

export default async function Page({ params }) {
  await cookies() // 요청마다 렌더하게 만들어서 fetch 캐시만 남긴다
  const { id } = await params
  const res = await fetch(`https://jsonplaceholder.typicode.com/posts/${id}`, {
    next: { revalidate: 60 * 60 * 24 },
  })
  const post = await res.json()
  return <h1>{post.title}</h1>
}
```

먼저 빌드 결과부터 볼게요. `.next`에는 `cache`가 있는데, standalone 쪽에는 없어요.

```text
.next/             app-path-routes-manifest.json BUILD_ID cache diagnostics ... server standalone static
.next/standalone/.next/   app-path-routes-manifest.json BUILD_ID ... server
```

이제 Next 내부 디버그 플래그를 켜고 띄워요. 공식 문서에 없는 내부용 플래그라 버전에 따라 바뀔 수 있어요.

```bash
cd .next/standalone
NEXT_PRIVATE_DEBUG_CACHE=1 node server.js
```

세 가지 상황을 차례로 만들어 봤어요. standalone 폴더를 두 벌 복사해서 하나는 "같은 디스크로 재시작"에, 하나는 "새 컨테이너"에 썼어요.

| 상황 | 요청 | 응답 시간 | 캐시 로그 |
| --- | --- | --- | --- |
| 처음 띄운 서버 | `/posts/1` | 0.51초 | `get … false` → `set …` |
| | `/posts/1` 다시 | 0.01초 | `get … true` |
| | `/posts/2` | 0.07초 | `get … false` → `set …` |
| 같은 디스크로 재시작 | `/posts/1` | 0.05초 | `get … false` (`set` 없음) |
| 새 복사본 (빈 디스크) | `/posts/1` | 0.69초 | `get … false` → `set …` |
| | `/posts/1` 다시 | 0.01초 | `get … true` |

실제 로그는 이렇게 찍혀요. 첫 서버에서 같은 페이지를 두 번 요청했을 때예요.

```text
FileSystemCache: get b08a5a42ad67…556f4b [] FETCH false
FileSystemCache: set b08a5a42ad67…556f4b
FileSystemCache: get b08a5a42ad67…556f4b [] FETCH true
```

첫 요청 뒤에는 디스크에 파일이 생겨요. 파일 이름이 로그의 캐시 키예요.

```text
$ find .next/cache -type f
.next/cache/fetch-cache/b08a5a42ad67…556f4b
.next/cache/fetch-cache/90790f21a8bf…5df12
```

여기서 헷갈리기 쉬운 줄이 하나 있어요. 같은 디스크로 재시작한 뒤의 `get … false`예요. 이 로그만 보면 캐시를 못 찾은 것 같지만, 뒤에 `set`이 없고 응답도 0.05초로 빨라요.

소스를 보면 이유가 있어요. 이 로그의 `true/false`는 메모리 LRU에서 찾았는지만 알려 주고, 디스크를 읽기 전에 찍혀요([file-system-cache.ts#L150](https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/lib/incremental-cache/file-system-cache.ts#L150)). 재시작으로 메모리는 비었지만 디스크에서 찾았으니 원본을 다시 받을 필요가 없었던 거죠. 진짜 미스인지는 `get … false` 다음에 `set`이 따라오는지로 봐야 해요.

이 결과가 앞의 이야기를 그대로 보여 줘요.

- 프로세스를 다시 띄우는 것만으로는 캐시가 사라지지 않아요. 디스크가 남아 있으면 이어서 써요.
- 캐시를 비우는 건 디스크가 바뀌는 순간이에요. 새 컨테이너는 이미지에서 시작하고, 이미지에는 `.next/cache`가 없어요.
- 컨테이너 배포에서 배포는 곧 새 컨테이너라서, 모든 파드가 "새 복사본" 줄에서 다시 시작해요.

응답 시간은 로컬 PC에서 외부 API를 부른 값이라 크기보다는 차이만 봐 주세요. 첫 요청에는 서버가 처음 뜰 때의 준비 시간도 섞여 있어요. 디스크가 얼마나 찼는지는 `du -sh .next/cache/fetch-cache`로 볼 수 있고, 모노레포에서 standalone으로 띄웠다면 `apps/<앱>/.next/cache/fetch-cache`예요.

## 마치며

처음엔 배포 직후 캐시를 못 타는 요청이 늘어난 걸 보고 "TTL을 늘리면 되겠지"라고 생각했어요. 그런데 소스를 따라가 보니 TTL은 백엔드 호출 수를 정하고, 사용자가 기다리는 미스는 파드가 언제 새로 뜨는지가 정하고 있었어요. 캐시를 설계할 때 "얼마나 오래 두나"보다 "이 캐시는 누구의 수명을 따라가나"를 먼저 물어봐야 한다는 걸 배웠어요.

### 참고 자료

- [Next.js — Self-Hosting: Configuring Caching](https://nextjs.org/docs/app/guides/self-hosting)
- [Next.js — cacheHandler](https://nextjs.org/docs/app/api-reference/config/next-config-js/incrementalCacheHandlerPath)
- [Next.js — cacheHandlers](https://nextjs.org/docs/app/api-reference/config/next-config-js/cacheHandlers)
- [Next.js — cacheMaxMemorySize](https://nextjs.org/docs/app/api-reference/config/next-config-js/cacheMaxMemorySize)
- [Next.js — output: standalone](https://nextjs.org/docs/app/api-reference/config/next-config-js/output)
- Next.js 16.4.6 소스: [build/index.ts](https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/build/index.ts), [file-system-cache.ts](https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/lib/incremental-cache/file-system-cache.ts), [incremental-cache/index.ts](https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/lib/incremental-cache/index.ts), [patch-fetch.ts](https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/lib/patch-fetch.ts)
