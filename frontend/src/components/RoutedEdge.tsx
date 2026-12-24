"use client";

import {
  BaseEdge,
  getSmoothStepPath,
  type EdgeProps,
} from "@xyflow/react";
import { memo } from "react";

export interface RoutePoint {
  x: number;
  y: number;
}

export function buildRoundedRoutePath(
  points: RoutePoint[],
  radius = 8,
): string {
  const cleaned: RoutePoint[] = [];

  for (const point of points) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;

    const previous = cleaned[cleaned.length - 1];
    if (
      previous &&
      Math.abs(previous.x - point.x) < 0.5 &&
      Math.abs(previous.y - point.y) < 0.5
    ) {
      continue;
    }

    cleaned.push(point);
  }

  if (cleaned.length === 0) return "";
  if (cleaned.length === 1) return `M ${cleaned[0].x} ${cleaned[0].y}`;

  let path = `M ${cleaned[0].x} ${cleaned[0].y}`;

  for (let index = 1; index < cleaned.length - 1; index += 1) {
    const previous = cleaned[index - 1];
    const current = cleaned[index];
    const next = cleaned[index + 1];

    const incoming = { x: previous.x - current.x, y: previous.y - current.y };
    const outgoing = { x: next.x - current.x, y: next.y - current.y };
    const incomingLength = Math.hypot(incoming.x, incoming.y);
    const outgoingLength = Math.hypot(outgoing.x, outgoing.y);

    if (incomingLength === 0 || outgoingLength === 0) {
      path += ` L ${current.x} ${current.y}`;
      continue;
    }

    const cross = Math.abs(
      incoming.x * outgoing.y - incoming.y * outgoing.x,
    );

    if (cross < 1e-6) {
      path += ` L ${current.x} ${current.y}`;
      continue;
    }

    const cornerRadius = Math.min(
      radius,
      incomingLength / 2,
      outgoingLength / 2,
    );
    const cornerStart = {
      x: current.x + (incoming.x / incomingLength) * cornerRadius,
      y: current.y + (incoming.y / incomingLength) * cornerRadius,
    };
    const cornerEnd = {
      x: current.x + (outgoing.x / outgoingLength) * cornerRadius,
      y: current.y + (outgoing.y / outgoingLength) * cornerRadius,
    };

    path += ` L ${cornerStart.x} ${cornerStart.y}`;
    path += ` Q ${current.x} ${current.y} ${cornerEnd.x} ${cornerEnd.y}`;
  }

  const last = cleaned[cleaned.length - 1];
  path += ` L ${last.x} ${last.y}`;

  return path;
}

function readRoutePoints(data: EdgeProps["data"]): RoutePoint[] | null {
  const raw = data?.routePoints;
  if (!Array.isArray(raw)) return null;

  const points: RoutePoint[] = [];

  for (const point of raw) {
    if (
      point &&
      typeof point === "object" &&
      Number.isFinite((point as RoutePoint).x) &&
      Number.isFinite((point as RoutePoint).y)
    ) {
      points.push({ x: (point as RoutePoint).x, y: (point as RoutePoint).y });
    }
  }

  return points.length >= 2 ? points : null;
}

function RoutedEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style,
  markerEnd,
  markerStart,
  interactionWidth,
  data,
}: EdgeProps) {
  const routePoints = readRoutePoints(data);

  if (routePoints) {
    const middle = routePoints[Math.floor(routePoints.length / 2)];

    return (
      <BaseEdge
        id={id}
        path={buildRoundedRoutePath(routePoints)}
        labelX={middle.x}
        labelY={middle.y}
        style={style}
        markerEnd={markerEnd}
        markerStart={markerStart}
        interactionWidth={interactionWidth ?? 0}
      />
    );
  }

  const [path, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
    borderRadius: 8,
  });

  return (
    <BaseEdge
      id={id}
      path={path}
      labelX={labelX}
      labelY={labelY}
      style={style}
      markerEnd={markerEnd}
      markerStart={markerStart}
      interactionWidth={interactionWidth ?? 0}
    />
  );
}

export default memo(RoutedEdge);
