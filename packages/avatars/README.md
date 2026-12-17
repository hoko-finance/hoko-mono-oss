# Hoko Avatars

Beautifully crafted unique avatar placeholder for your next react project

Lightweight and customizable ❤️

## Features

- 🌈 **40 Colors** - Colors are so on point that most of the projects can use it without changing it
- 💠 **60 Shapes** - Beautifully crafted shapes that are unique to your user with color combination
- 🆎 **Text or Shapes** 🔸 - Use letters (eg. JD for John Doe) or unique shapes
- 🤠 **Unique to user** - Generated avatars are unique to the string that you provide, it means if you pass user@gmail.com you will always get the same avatar
- 🕊 **Lightweight** - less than 20kb compressed + gzipped
- ✍️ **Customizable** - use shadows, change size, provide alternative text to display

## Installation

This is a private workspace package, vendored from the MIT-licensed
`avatar-react` and consumed straight from source (no build step, same as
`@hoko/ui`). Because it keeps the upstream code as-is — the Mersenne Twister
PRNG and 60 decorative SVGs — `biome.json` relaxes a few lint rules for
`packages/avatars/**`.

Add it to the app that needs it:

```jsonc
// apps/web/package.json
"dependencies": {
  "@hoko/avatars": "workspace:*"
}
```

## Getting Started

Import Avatars to your app, then use it anywhere you want.

```jsx
import Avatars from '@hoko/avatars'

export default function MyAvatar() {
  return (
    <Avatars value="user@gmail.com" />
  )
}
```

## Customization

### `value: string`

This is required for plugin to work, each value generates a random avatar to unique to this value, so each time plugin renders, you will get the same results.

```jsx
<Avatars value="user@gmail.com" />
```

### `displayValue?: string`

Override default text by providing displayValue

for example if you provide `value=”user@gmail.com”` the character output will be the first 2 letters of value which is “BE”, if you pass `displayValue=”BU”` you can override it to **BU**

```jsx
<Avatars value="user@gmail.com" displayValue="BE" />
```

### `style?: character | shape  (default character)`

Use shape or character as avatar.

```jsx
<Avatars value="user@gmail.com" style="character" />
```

### `size?: number  (default 32)`

Override default size (32px) by providing a number.

```jsx
<Avatars value="user@gmail.com" size={32} />
```

### `shadow?: boolean  (default false)`

Enable shadow around the avatar.

```jsx
<Avatars value="user@gmail.com" shadow={false} />
```

### `radius?: number` (default [size](###size-number--default-32))

Override the radius of the avatar, it takes `size` by default to always turn it to a circle

```jsx
<Avatars value="user@gmail.com" radius={10} />
```

### `border?: boolean  (default false)`

Toggle border

```jsx
<Avatars value="user@gmail.com" border={false} />
```

### `borderSize?: number  (default 2)`

Override border width

```jsx
<Avatars value="user@gmail.com" borderSize={2} />
```

### `borderColor?: string  (default #fff)`

Override border color

```jsx
<Avatars value="user@gmail.com" borderColor="#fff" />
```

## License

MIT
