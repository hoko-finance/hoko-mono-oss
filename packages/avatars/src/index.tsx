import { setup, styled } from 'goober';
import * as React from 'react';
import { BACKGROUND_COLORS, SHAPE_COLORS, TEXT_COLORS } from './lib/colors';
import randiman from './lib/random';
import Shape, { type ShapeNames } from './shape/Shape';

// initialize goober
setup(React.createElement, undefined, undefined, (props: any) => {
  for (const prop in props) {
    if (prop[0] === '$') {
      delete props[prop];
    }
  }
});

const DEFAULTS = {
  style: 'character',
  size: 32,
  shadow: false,

  border: false,
  borderSize: 2,
  borderColor: '#fff',
};

interface WrapperProps {
  size: number;
  color: string;

  $shadow?: boolean;

  $border?: boolean;
  $borderSize?: number;
  $borderColor?: string;
  $radius?: number;
}

const Wrapper = styled('div')<WrapperProps>`
  width: ${(p) => p.size}px;
  height: ${(p) => p.size}px;
  border-radius: ${(p) => p.$radius || p.size}px;
  background-color: #${(p) => p.color};

  ${(p) => p.$border && `border: ${p.$borderSize}px solid ${p.$borderColor};`}

  box-sizing: border-box;

  display: flex;
  justify-content: center;
  align-items: center;
  user-select: none;

  &:hover {
    z-index: 3;
  }

  ${(p) =>
    p.$shadow &&
    `
    box-shadow:
      0px 3px 8px rgba(18, 18, 18, 0.04),
      0px 1px 1px rgba(18, 18, 18, 0.02);
  `}
`;

// implement size
const Text = styled('p')<{ color: string; size: number }>`
  /* Reset */
  margin: 0;
  padding: 0;
  text-align: center;
  box-sizing: border-box;

  font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;

  font-size: ${(p) => Math.round((p.size / 100) * 37)}px;
  color: #${(p) => p.color};
  line-height: 0;
  text-transform: uppercase;
  font-weight: 500;
`;

type Style = 'character' | 'shape';
interface Params {
  displayValue?: string;
  // this should be unique to user, it can be email, user id, or full name
  value: string;
  size?: number;
  shadow?: boolean;
  style?: Style;

  // toggle border
  border?: boolean;
  borderSize?: number;
  borderColor?: string;
  radius?: number;
}

export default function Avatars(params: Params) {
  const {
    style = DEFAULTS.style,
    displayValue,
    value,
    radius,
    size = DEFAULTS.size,
    shadow = DEFAULTS.shadow,
    border = DEFAULTS.border,
    borderSize = DEFAULTS.borderSize,
    borderColor = DEFAULTS.borderColor,
  } = params;

  // get first two letters
  const name = String(displayValue || value).substring(0, 2);

  // generate unique random for given value
  const key = randiman({ value, min: 0, max: BACKGROUND_COLORS.length - 1 });
  // there is 60 shapes so generate between 1 and 60
  const shapeKey = randiman({ value, min: 1, max: 60 });

  return (
    <Wrapper
      size={size}
      color={BACKGROUND_COLORS[key]!}
      $shadow={shadow}
      $border={border}
      $borderSize={borderSize}
      $borderColor={borderColor}
      $radius={radius}
    >
      {style === 'character' ? (
        <Text color={TEXT_COLORS[key]!} size={size}>
          {name}
        </Text>
      ) : (
        <Shape
          name={`Shape${shapeKey}` as ShapeNames}
          color={SHAPE_COLORS[key]!}
          size={Math.round((size / 100) * 50)}
        />
      )}
    </Wrapper>
  );
}
