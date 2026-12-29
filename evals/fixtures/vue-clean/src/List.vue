<script setup lang="ts">
import { computed, ref } from "vue";
const items = ref([{ id: 1, name: "Alpha", active: true }]);
const activeItems = computed(() => items.value.filter((i) => i.active));
</script>

<template>
  <ul>
    <li v-for="item in activeItems" :key="item.id">{{ item.name }}</li>
  </ul>
</template>
