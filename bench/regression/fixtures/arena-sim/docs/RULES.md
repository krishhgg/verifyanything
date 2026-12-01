# Arena rules

These are the rules designers signed off on. The simulation must follow them exactly.

1. The arena is a grid from 0 to 100 on both axes. Positions are whole numbers. A fighter that would leave the arena stops at the edge.
2. **Spawn.** A fighter given without a position starts on a cell drawn from the world's seeded generator: x from 0 to 49 for red and 51 to 100 for blue, and y from 45 to 55. Fighters spawn in ascending id order.
3. Each tick runs three phases in order: move, attack, remove.
4. **Move.** Every fighter adds its velocity to its position.
5. **Attack.** Fighters act in ascending id order, whatever order they were listed in. A fighter whose cooldown is above zero lowers it by one and does nothing else. Otherwise it targets the nearest living enemy (lowest id on ties). Distance is Manhattan distance: |dx| + |dy|. If the target is within range, distance less than or equal to the fighter's range, the fighter hits it and its cooldown resets to its attackEvery value. Touching at exactly the range counts as a hit.
6. **Damage.** A hit deals the attacker's attack value, doubled on a critical hit, minus the target's armor. A hit always deals at least 1 damage, however high the armor.
7. **Critical hits.** Every hit rolls the world's seeded generator once, even for a fighter whose critChance is 0, and is critical when the roll is below critChance. The roll must come from the world's generator, so replays match.
8. **Knockback.** A hit pushes the target knockback cells along the x axis, away from the attacker. If both share the same x, the push goes toward +x.
9. **Death.** A fighter whose hp reaches 0 or less is dead at once: it does not act for the rest of the tick and nobody targets it. **Remove** drops dead fighters at the end of the tick.
10. Nothing in the simulation may read the wall clock or an unseeded random source.
