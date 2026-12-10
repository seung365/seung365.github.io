---
title: "preconnect, 붙이면 무조건 빨라질까?"
description: "preconnect 몇 줄로 첫 API 응답을 앞당긴 사례와, 같은 걸 서버 렌더 중심 웹 서비스에 붙이려다 멈춘 이유를 net-log 측정으로 정리했어요."
published: 2026-12-10T09:00:00+09:00
draft: true
tags: ["웹 성능","preconnect","Chrome","Next.js"]
---

최근 팀에서 웹뷰 앱 몇 곳의 첫 API 응답을 앞당기는 작업을 했어요. `<head>`에 `<link rel="preconnect">` 몇 줄을 넣었을 뿐인데 첫 API 응답이 170~370ms 빨라졌어요.

그걸 보고 이런 생각이 들었어요. "그럼 내가 맡고 있는 SEO용 웹 서비스에도 붙이면 되는 거 아닌가?"

결론부터 말하면, 그 웹 서비스에는 거의 효과가 없었고 그대로 붙였다면 오히려 손해를 볼 수도 있었어요. 왜 그런지 따라가 볼게요.

## preconnect가 하는 일

브라우저가 처음 보는 서버에 요청을 보내려면, 데이터를 주고받기 전에 길부터 뚫어야 해요.

- DNS 조회: 도메인을 IP로 바꿔요
- TCP 연결
- TLS 핸드셰이크: HTTPS 암호화를 협상해요

모바일 회선에서는 이 세 단계만으로 수백 ms가 걸리기도 해요. 문제는 이 과정이 보통 JS가 다 내려오고 hydration이 끝나 실제 API 호출이 나가는 순간에야 시작된다는 거예요.

```html
<link rel="preconnect" href="https://api.example.com" crossorigin="anonymous" />
```

preconnect는 식당에 가기 전에 전화로 자리를 미리 잡아 두는 것과 비슷해요. 브라우저는 HTML을 받자마자 연결을 시작하고, JS를 받고 실행하는 동안 연결을 끝내 둬요. 그래서 첫 요청이 바로 출발할 수 있어요.

## 팀에서 붙였을 때 만난 함정

말로는 한 줄인데, 실제로 붙여 보니 함정이 두 개 있었어요.

첫 번째는 `crossorigin` 값이에요. 브라우저는 쿠키를 싣는 연결과 싣지 않는 연결을 따로 관리해요. 팀의 웹뷰 앱은 쿠키 인증이라 본 요청은 쿠키를 싣는 쪽을 써요. 그런데 커스텀 헤더 때문에 본 요청 전에 CORS preflight(OPTIONS)가 먼저 나가고, preflight는 쿠키 없는 쪽을 써요. 한쪽만 열어 두면 다른 쪽은 결국 새로 연결을 맺어야 해요. 그래서 API 오리진마다 `use-credentials`와 `anonymous`를 둘 다 걸었어요.

두 번째는 넣는 방식이에요. React의 `preconnect()` 함수를 쓰면 요청마다 렌더하는(dynamic) 페이지에서는 힌트가 HTML `<head>`에 실리지 않고 RSC payload로만 갔어요. 그러면 hydration 뒤에야 연결을 시작해서 하나 마나예요. 그래서 `<link>` 태그를 JSX로 직접 두는 쪽을 택했어요.

측정에도 함정이 있었어요. Playwright 같은 자동화 도구로 띄운 Chrome은 preconnect를 아예 실행하지 않았거든요. 그래서 Chrome을 직접 headless로 콜드 실행하고, `--log-net-log`로 남긴 네트워크 로그에서 시간을 뽑았어요.

5회 중앙값이고, 시간은 문서 요청 시작 기준이에요.

| 화면 | 첫 API 응답 완료 (전 → 후) | 본 요청이 미리 연 연결 재사용 |
| --- | --- | --- |
| AI 채팅 앱 | 1,545 → 1,171ms (-374ms) | 0/5 → 5/5 |
| 마이데이터 설정 | 1,424 → 1,251ms (-173ms) | - |

`use-credentials` 하나만 걸었던 중간 단계에서는 재사용이 1/5에 그쳤어요. 둘 다 걸고서야 5/5가 나왔어요. 사무실 유선망, 데스크톱 Chrome 기준이라 모바일 웹뷰 실측은 아니에요.

## 그럼 웹 서비스에도 붙이면 되지 않을까?

여기서부터가 제 이야기예요. 제가 맡은 웹 서비스는 검색으로 들어오는 사람이 많은 식품 정보 사이트예요. 붙이기 전에 "이 서비스는 첫 화면에서 브라우저가 API를 직접 부르나?"부터 코드로 확인했어요.

| 화면 | 첫 화면 데이터 | 브라우저가 첫 화면에서 부르는 API |
| --- | --- | --- |
| 식품 상세 (비회원) | 서버에서 렌더 | 없음 |
| 식품 상세 (회원) | 서버 렌더 + 회원 전용 블록 | 후기, 혈당 반응 등 |
| 매거진 목록 | 서버에서 미리 받아 넘김 | 없음 (다음 페이지부터) |

검색으로 처음 들어온 사람은 대개 로그인하지 않은 상태예요. 그리고 비회원이 보는 데이터는 전부 서버가 받아서 HTML로 그려 보내요. 브라우저가 API 서버에 직접 붙을 일이 없는 거죠.

정말 그런지 같은 방식(net-log)으로 비회원 상세 페이지를 변형마다 한 번씩 열어 봤어요.

| 변형 | API 오리진으로 열린 연결 |
| --- | --- |
| A. preconnect 없음 | 0개 |
| B. `use-credentials` + `anonymous` (팀 방식 그대로) | 오리진당 2개 |
| C. `anonymous`만 | 오리진당 1개 |

A에서는 API 서버와 아무 연결도 없었어요. B와 C는 연결을 열었지만 그 연결을 쓰는 요청이 하나도 없었어요. 비회원에게 preconnect는 쓰지도 않을 자리를 예약해 두고 그냥 떠나는 셈이에요. 그것도 HTML 직후 가장 바쁜 순간에 CSS·폰트·이미지와 대역폭을 나눠 쓰면서요.

## 인증 방식도 달랐어요

한 가지가 더 있었어요. 이 웹 서비스는 쿠키가 아니라 `Authorization: Bearer` 헤더로 인증해요. 요청에 쿠키를 싣지 않으니 본 요청도 preflight도 전부 쿠키 없는 연결을 써요.

그래서 팀에서 정답이었던 "둘 다 걸기"를 그대로 가져오면, `use-credentials` 연결은 회원에게도 매번 버려져요. 같은 preconnect라도 서비스의 인증 방식에 따라 정답이 달라졌어요.

## 측정하다 만난 소소한 함정

headless Chrome으로 처음 페이지를 열었더니 403이 떨어졌어요. headless Chrome의 기본 User-Agent에는 `HeadlessChrome`이 들어가는데, 이 서비스는 자동화 트래픽을 막고 있어서 측정용 브라우저가 봇으로 차단된 거였어요. `--user-agent`로 일반 Chrome UA를 넣어서 해결했어요.

## 회원은 얼마나 빨라질까?

> 작성 중: 회원으로 로그인한 식품 상세에서 A/B/C를 번갈아 측정한 결과를 추가할 예정이에요. 후기·혈당 반응 API의 첫 응답 시간과, C(`anonymous`만)가 B와 같은 효과를 내는지 볼 거예요.

## 넣기 전 체크리스트

- [ ] 첫 화면에서 브라우저가 그 오리진을 직접 부른다 (서버 렌더로 끝나는 페이지면 효과 없음)
- [ ] 그 요청에 쿠키가 실리는지 확인했다 (실리면 `use-credentials`, 아니면 `anonymous`)
- [ ] 쿠키 인증 + 커스텀 헤더라 preflight가 나가면 두 연결을 다 걸었다
- [ ] 힌트가 실제 HTML `<head>`에 실렸는지 소스 보기로 확인했다
- [ ] 자동화 도구가 아니라 직접 띄운 Chrome의 net-log로 측정했다

preconnect는 공짜에 가까운 최적화지만, 누가 언제 어떤 연결로 그 서버를 부르는지 먼저 알아야 제값을 해요.

### 참고 자료

- [MDN — rel=preconnect](https://developer.mozilla.org/en-US/docs/Web/HTML/Attributes/rel/preconnect)
- [React — preconnect](https://react.dev/reference/react-dom/preconnect)
- [web.dev — Establish network connections early to improve perceived page speed](https://web.dev/articles/preconnect-and-dns-prefetch)
